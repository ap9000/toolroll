/**
 * The iPhone's approvals (ADR 0005 Gate 2, ADR 0006 Slice 3; owner decisions 2026-11-29): each phone's own setting, kept
 * on the Mac, and the acts a phone may do only while its approvals are unlocked — resume, unhold and an irreversible
 * answer — each re-proved inside its own write transaction, never on a phone's word (a forged confirm:true is nothing).
 * Retry needs the exact build and plan it was pressed on, and never renews a person's fast-start window.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sendFinding, escalateFindingToPerson } from "../findings.js";
import { liveCommandsShown, savedCommands } from "../live-detail.js";
import { canvasProjectId } from "../canvas-reads.js";
import { canvasIdKey } from "./canvas.js";
import { addApprover, approve, propose } from "../scope.js";
import { openStore, verifiedAuthor, type Store } from "../store.js";
import { flowFromSteps } from "../flows.js";
import { workflowProject } from "../workflow-edit.js";
import { enrollAndUnlock, simulatedPasskey, assertionPayload } from "../../test/webauthn-test-support.js";
import { createCompanionActions, type CompanionActionHandlers } from "./actions.js";
import { PHONE_SHARED_ACTIONS } from "../chat-actions.js";
import { PHONE_TASK_ACTIONS } from "../lead-doors.js";
import { LEAD_ANSWER_ACTION } from "../lead-try-again.js";
import { cardAct, cardActs, phoneAct, phoneParams } from "./phone-policy.js";
import { PHONE_METHODS, type PairedDevicePrincipal } from "./daemon.js";
import { PHONE_COVERAGE, observePhoneSessions, phoneActivity, activePasskeyLease, deviceApprovalWindowMinutes, phoneApprovalPolicyOf, renewPasskeyLease, setPasskeyApprovalWindowMinutes, setPhoneApprovalPolicy } from "./passkey-gate.js";
import type { CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, consumePasskeyChallenge, getPasskeyChallenge, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";
import { decisionsFlow } from "../../test/flow-decisions.js";
import { phoneTerminal } from "../../test/phone-terminal.js";
import { TerminalConnection } from "./terminals.js";
import { Crew } from "../crew/board.js";
import { CrewPostInputSchema } from "../contracts/crew.js";
import { anchorRelease, crewSweep } from "../../test/crew.js";
import { FrameType, TerminalTag, type CompanionFrame } from "./framing.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { ownerModeSetting, setOwnerMode } from "../owner-mode.js";
import { phoneHold } from "./task-question.js";
import { familyStamp } from "./list-actions.js";
import { CompanionWorkError, createCompanionWork } from "./work.js";

test("every phone method has a policy and unknown routes fail closed", () => {
  for (const method of PHONE_METHODS) {
    const act = phoneAct(method, {});
    if (act !== "none") expect(Object.hasOwn(PHONE_COVERAGE, act), method).toBe(true);
  }
  for (const [method, params, expected] of [
    ["task.respond", { action: "task-reply" }, "flow.task-reply"],
    ["task.respond", { action: "release-hold" }, "flow.release-hold"],
    ["task.respond", { action: "check-stop" }, "flow.check-stop"],
    ["passkey.policy", { action: "commands" }, "policy.commands"],
    ["models.set.v1", { action: "routing" }, "policy.routing"],
    ["task.scope", {}, "flow.task.scope"], ["finding.close", {}, "flow.finding.close"],
    ["task.archive", { challenge: "bound" }, "flow.task.archive"],
    ["task.archive", {}, "restore"], ["task.restore", {}, "restore"], ["task.delete", {}, "restore"],
    ["task.result.retry", {}, "retry"], ["task.unhold", {}, "unhold"], ["task.plan", { source: "earlier" }, "retry"],
    ["passkey.policy", { action: "fast" }, "policy.fast"], ["passkey.policy", { minutes: 60 }, "policy"],
    ["task.ship", { anyway: true }, "exception"], ["release.approve", {}, "release"],
    ["task.recover", { action: "retry" }, "retry"], ["task.recover", { action: "recheck" }, "retry"],
    ["task.recover", { action: "route" }, "policy.models"], ["task.recover", { action: "place" }, "policy"],
    ["task.recover", { action: "resume" }, "policy"], ["task.recover", { action: "unlink" }, "policy"],
    ["chat.direct.send", { sendAnyway: true }, "policy.secret"], ["models.set.v1", {}, "policy.models"],
    ["lead.pins.read", {}, "none"],
    ["lead.pins.set", {}, "none"],
    ["lead.pins.reorder", {}, "none"],
    ["lead.crew.read", {}, "none"],
    ["crew.board.list", {}, "none"],
    ["crew.board.read", {}, "none"],
    ["crew.board.thread", {}, "none"],
    ["crew.board.spend", {}, "none"],
    ["crew.board.configure", {}, "none"],
    ["crew.board.post", {}, "none"],
    ["crew.board.reply", {}, "none"],
    ["crew.board.resolve", {}, "none"],
    ["crew.board.redirect", {}, "none"],
    ["crew.board.stop", {}, "none"],
    ["crew.note.again", {}, "none"],
    ["crew.answer.change", {}, "none"],
    ["chat.stop", {}, "none"], ["task.stop", {}, "none"], ["task.decline", {}, "decline"],
  ] as const) expect(phoneAct(method, params), method).toBe(expected);
  expect(cardAct("hold", undefined)).toBe("control");
  for (const act of ["release", "exception", "protected", "policy", "policy.fast", "policy.secret",
    "flow.check-stop", "policy.commands", "policy.routing", "update.start", "update.cancel", "update.rollback"] as const) expect(PHONE_COVERAGE[act], act).toBe("live");
  for (const act of ["ship", "land", "publish"] as const) expect(PHONE_COVERAGE[act], act).toBe("session");
  expect(new Set(Object.keys(cardActs))).toEqual(new Set([...PHONE_SHARED_ACTIONS, ...PHONE_TASK_ACTIONS]));
  expect(cardAct("task_action", "stop_waiting")).toBe("policy");
  expect(() => phoneParams("unknown", {})).toThrow();
});

const T0 = new Date("2026-11-29T10:00:00.000Z");
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let dir: string, store: Store, evidenceRoot: string, repo: string, token: string;
let clockAt = T0.getTime();
const clock = () => new Date(clockAt);

function work() {
  return createCompanionWork({
    runtime: { store, clock, evidenceRoot, managedRepos: () => [repo], visible: one => one === repo, familyOf: task => store.taskFamilyOf(task, [repo], false), runVisible: () => true },
    nowMs: () => clockAt,
  });
}
function actions(): CompanionActionHandlers {
  const runtime = { store, clock, evidenceRoot, managedRepos: () => [repo], visible: (r: string | null) => r !== null, familyOf: (id: string) => store.taskFamilyOf(id, null, true), runVisible: () => true,
    taskRepoOf: () => repo, workAccess: () => ({ ok: true }) as never, options: {} as never, liveCeiling: () => ({ repos: new Set([repo]), roots: new Set([repo]) }) } as unknown as CompanionReadRuntime;
  return createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
}
function pairPhone(deviceId: string, account = "alex"): PairedDevicePrincipal {
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId, accountName: account, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf(account)!.generation, createdAt: clock().toISOString() });
  expect(activatePendingDevice(store, deviceId, clock())).toBe("activated");
  return { kind: "paired-device", deviceId, accountName: account, workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
}
function taskWithRun(taskId: string): { refId: number; runId: number; digest: string } {
  store.createTask({ id: taskId, title: "Phone approvals task" }, clock());
  const ref = store.lookupRef(taskId)!.id;
  store.placeTask(ref, repo, {}, clock());
  propose(store, { taskId, goal: "Do the work", touches: ["src/"], acceptance: [{ id: "c1", statement: "Tests pass", how: null, evidence: ["manual-review"] }], now: clock() });
  const scope = store.getScope(taskId)!;
  if (!approve(store, taskId, "alex", clock(), scope.digest, token).ok) throw new Error("approve");
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error("route");
  store.handle.prepare("INSERT INTO claim (task_ref, runner, lease_id, lease_generation, acquired_at, heartbeat_at, expires_at) VALUES (?, 'local', ?, 1, ?, ?, ?)")
    .run(ref, `lease-${taskId}`, clock().toISOString(), clock().toISOString(), new Date(clock().getTime() + 60_000).toISOString());
  const runId = store.startRun({ taskRef: ref, leaseId: `lease-${taskId}`, runner: "local", branch: `so/${taskId}`, worktree: `/pool/${taskId}`, route: route.stamp, now: clock() });
  store.stampRun(runId, { scopeDigest: scope.digest });
  return { refId: ref, runId, digest: scope.digest };
}
/** The Lead's card for a note this attempt was reminded of and never read. */
function missedNote(thread: number, task: string, run: number): number {
  const note = store.fileSteerNoteForRun(task, verifiedAuthor("lead"), "Use the shared parser.", clock(), { run, key: `missed-${task}` });
  if (!note.ok) throw new Error(note.reason);
  store.markSteerMailed(note.id, run, clock());
  store.recordLiveSend(note.id, run, clock());
  store.markLiveMissed(note.id, run, clock());
  const session = store.mintLeadSession({ approver: "alex", approverGeneration: store.accountOf("alex")!.generation, credentialKey: task, ceilingMicrousd: 10_000_000, ceilingDigest: store.getLeadThread(thread)!.ceilingDigest, termsDigest: "fixture" }, clock());
  const turn = store.openLeadTurn({ approver: "alex", session, thread, credentialKey: task, reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, clock());
  if (!turn.ok) throw new Error(turn.reason);
  const started = store.startLeadTurn(turn.id, clock());
  if (!started.ok) throw new Error("start");
  const card = store.draftLeadProposal({ thread, turn: turn.id, kind: "steer", payload: { task }, ceilingDigest: store.getLeadThread(thread)!.ceilingDigest }, clock());
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Done.", activity: "" } }, clock());
  if (!store.casLeadProposal(card, "pending", "confirmed", "alex", { ok: true, kind: "steer", taskId: task, note: note.id }, clock())) throw new Error("card");
  return card;
}
async function codeOf(fn: () => unknown): Promise<string> {
  try { await fn(); return "ok"; } catch (err) {
    return err instanceof CompanionWorkError || (err as { code?: unknown }).code !== undefined ? String((err as { code: unknown }).code) : `threw:${String(err)}`;
  }
}
const handle = () => derivePasskeyUserHandle(store.workspaceIdentity().id, "alex");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "phone-approvals-"));
  evidenceRoot = join(dir, "evidence");
  mkdirSync(evidenceRoot);
  mkdirSync(join(dir, "app"));
  repo = realpathSync(join(dir, "app"));
  store = openStore(join(dir, "orders.db"));
  for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "ops", T0);
  clockAt = T0.getTime();
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap");
  token = alex.token;
  loadOrCreateCompanionHostKeys(store.handle, T0);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

test("a protected workflow cannot spend an ordinary session after review", async () => {
  const phone = pairPhone("protected"), handlers = actions(), key = simulatedPasskey();
  await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
  const asked = await handlers.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
  await handlers.passkeyUnlock(phone, { coverage: 1, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) });
  store.upsertProject(repo, "shop", clock());
  const definitionJson = JSON.stringify(flowFromSteps([
    { id: "build", title: "Build", kind: "task", instructions: "Build." },
    { id: "decide", title: "Continue?", kind: "approval" },
    { id: "open", title: "Open it", kind: "pull-request" },
  ]));
  const id = String(store.createFlow({ repo, name: "Upkeep", by: "alex", definitionJson }, clock())), project = workflowProject(repo);
  const { revision, intent } = handlers.workflowOpen(phone, { project, id }) as { revision: number; intent: { stamp: string } };
  for (const change of [{ act: "merge" }, { act: "schedule", schedule: "daily:09:00@Europe/London" }]) {
    const workflow = { project, id, revision, stamp: intent.stamp, change };
    const { digest, nonce } = handlers.workflowPreview(phone, { workflow }) as { digest: string; nonce: string };
    const review = { workflow, digest, nonce };
    const request = await handlers.approvalChallenge(phone, { ...review, verb: "flow", action: "workflow" }) as { challenge: string };
    expect(request).not.toMatchObject({ sessionEligible: true });
    expect(await codeOf(() => handlers.workflowConfirm(phone, { ...review, challenge: request.challenge,
      useFreshSession: true, idempotencyKey: KEY(change.act === "merge" ? 322 : 323) }))).toBe("passkey_step_up_required");
  }
  const { flow, cards } = decisionsFlow(store, repo), card = cards.owner!;
  const { digest } = await handlers.flowCardRead(phone, { flow, card }) as { digest: string };
  const target = { verb: "flow", action: "decide", decision: "approve", flow, card, digest };
  const issued = await handlers.approvalChallenge(phone, target) as { challenge: string };
  expect(issued).toMatchObject({ sessionEligible: true });
  store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", clock());
  const act = () => handlers.flowCardDecide(phone, { ...target, ...issued, useFreshSession: true, idempotencyKey: KEY(321) });
  expect(await codeOf(act)).toBe("passkey_step_up_required");
  expect(getPasskeyChallenge(store.handle, issued.challenge)?.consumedAt).toBeNull();
  expect(await handlers.approvalChallenge(phone, target)).not.toMatchObject({ sessionEligible: true });
});

test("Ask every time refuses control aliases without a live proof", async () => {
  const phone = pairPhone("control"), handlers = actions(), key = simulatedPasskey(), w = work();
  const { runId: run } = taskWithRun("control");
  await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
  store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 0, by: "alex", via: "phone", now: clock() }));
  for (const [index, method] of ["task.pause", "task.resume"].entries()) {
    const args = { task: "control", run, idempotencyKey: KEY(index), ...(index ? {} : { mode: "resume" }) };
    expect.soft(await codeOf(() => w.call(phone, method, args))).toBe("passkey_step_up_required");
  }
  // Stop takes no passkey, even here and on a protected project.
  store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", clock());
  expect(await w.call(phone, "task.stop", { task: "control", run, idempotencyKey: KEY(9) })).toMatchObject({ stopping: true });
});

test.each(["ordinary", "protected", "release"] as const)("a locked phone can stop, and every other crew change asks like task steering (%s work)", async kind => {
  const asks = kind !== "ordinary";
  const phone = pairPhone("control"), handlers = actions(), key = simulatedPasskey(), w = work();
  const { runId: run } = taskWithRun("control");
  await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
  store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 0, by: "alex", via: "phone", now: clock() }));
  const { runId: other } = taskWithRun("other");
  const { thread, sweep } = crewSweep(store, repo, ["control", "other"], clock());
  const { board } = await w.call(phone, "crew.board.configure", { sweep, enabled: true, idempotencyKey: KEY(2) }) as { board: number };
  const steer = { task: "control", run, note: "Focus on search first." };
  const claim = new Crew(store).post(board,{kind:"lane",lane:"control"},
    CrewPostInputSchema.parse({kind:"claim",body:"Checking search",files:["src/search.ts"]}),"first",clock());
  if (!claim.ok) throw Error(claim.reason);
  const cards = Object.fromEntries((["control", "other"] as const).map(task => [task, missedNote(thread, task, task === "control" ? run : other)]));
  store.setApprovalRules(repo, { notRequester: false, protectProject: kind === "protected", protectedPaths: [] }, "alex", clock());
  if (kind === "release") anchorRelease(store, repo, "control", clock());
  const base = await codeOf(() => w.call(phone, "task.steer", { ...steer, idempotencyKey: KEY(3) }));
  expect(base).toBe(asks ? "passkey_step_up_required" : "ok");
  const changes = work();
  const writes = [
    ["configure",{enabled:true}], ["post",{kind:"finding",body:"Check empty results."}],
    ["reply",{replyTo:claim.post.id,kind:"question",body:"Where?"}],
    ["resolve",{post:claim.post.id,path:"src/search.ts",body:"Go ahead."}],
  ] as const;
  for (const [i,[act,fields]] of writes.entries()) {
    const code = await codeOf(() => changes.call(phone,"crew.board."+act,{board,...fields,idempotencyKey:KEY(21+i)}));
    expect.soft(code,act).toBe(base);
  }
  expect(await codeOf(() => w.call(phone, "crew.board.redirect", { ...steer, board, idempotencyKey: KEY(5) }))).toBe(base);
  expect(await codeOf(() => changes.call(phone, "crew.note.again", { card: cards.control, idempotencyKey: KEY(31) }))).toBe(base);
  // The person's answer in place of the Lead's is a direction to the same agent.
  store.handle.prepare("UPDATE run SET attempt_key='a' WHERE id=?").run(run);
  const question = Number(store.handle.prepare("INSERT INTO agent_question (run,task_ref,attempt_key,key,question,asked_at) SELECT id,task_ref,'a','parser','Which parser?',? FROM run WHERE id=?").run(clock().toISOString(), run).lastInsertRowid);
  store.recordAction({ at: clock().toISOString(), actor: "lead for alex", repo, taskId: "control", runId: run, action: LEAD_ANSWER_ACTION, outcome: String(question), source: "work", detail: JSON.stringify({ kind: "plan", ref: "control", words: "The shared one.", note: null, card: cards.control }) });
  store.handle.prepare("UPDATE lead_proposal SET outcome_json=? WHERE id=?").run(JSON.stringify({ taskId: "control", answered: question }), cards.control!);
  expect(await codeOf(() => work().call(phone, "crew.answer.change", { card: cards.control, answer: "The old one.", idempotencyKey: KEY(41) }))).toBe(base);
  // The other agent's work is ordinary, so only a protected project asks for it.
  const elsewhere = kind === "protected" ? "passkey_step_up_required" : "ok";
  const besides = [
    ["crew.note.again", { card: cards.other }], ["crew.board.redirect", { board, task: "other", run: other, note: "Keep the names short." }],
    ["crew.board.post", { board, kind: "finding", body: "The names are in one file.", toLane: "other" }],
  ] as const;
  for (const [i, [method, fields]] of besides.entries())
    expect.soft(await codeOf(() => work().call(phone, method, { ...fields, idempotencyKey: KEY(32 + i) })), method).toBe(elsewhere);
  if (asks) {
    const method = "crew.board.redirect", body = JSON.stringify({ ...steer, board, idempotencyKey: KEY(6) }), salt = "s".repeat(32);
    const digest = createHash("sha256").update([salt, method, body].join("\n")).digest("hex");
    const { challenge } = await handlers.approvalChallenge(phone, { verb: "policy", action: "phone", digest }) as { challenge: string };
    const assertion = assertionPayload(key, challenge, handle());
    const redirect = (body: string) => w.call(phone, method, phoneParams(method, { phoneAct: { body, salt, challenge, assertion } }));
    expect(await codeOf(() => redirect(body.replace("search", "storage")))).toBe("passkey_step_up_required");
    expect(await redirect(body)).toMatchObject({ task: "control", run });
  }
  expect(await w.call(phone, "crew.board.stop", { board, task: "control", run, idempotencyKey: KEY(8) })).toMatchObject({ stopping: true });
  // Turning the chat off is free in ordinary projects only.
  expect(await codeOf(() => work().call(phone, "crew.board.configure", { board, enabled: false, idempotencyKey: KEY(9) }))).toBe(base);
  expect(store.handle.prepare("SELECT enabled FROM crew_board WHERE id=?").get(board)!["enabled"]).toBe(asks ? 1 : 0);
});

test("session idle, absence, dropped link, explicit lock and hard deadlines never depend on polling", async () => {
  const phone = pairPhone("sessions"), handlers = actions(), key = simulatedPasskey();
  await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
  const open = async () => {
    const ch = await handlers.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    expect(ch).toMatchObject({ binding: { coverage: 1, hardMinutes: 60, idleMinutes: 15 } });
    await handlers.passkeyUnlock(phone, { coverage: 1, challenge: ch.challenge, assertion: assertionPayload(key, ch.challenge, handle()) });
  };
  const active = () => activePasskeyLease(store, phone.deviceId, phone.accountName, clock());
  await open();
  clockAt += 899_999;
  expect(await handlers.passkeyStatus(phone)).toMatchObject({ freshUntil: clockPlus(1) });
  function clockPlus(ms: number) { return new Date(clockAt + ms).toISOString(); }
  clockAt++;
  expect(active()).toBeNull();
  for (const [left, back] of [["background", "foreground"], ["disconnected", "connected"]] as const) {
    await open();
    phoneActivity(store, phone, clock(), left);
    expect(active()).toBeNull();
    expect(await handlers.passkeyStatus(phone)).toMatchObject({ freshUntil: null });
    clockAt += 119_999;
    phoneActivity(store, phone, clock(), back);
    expect(active()?.session).toBe(true);
    phoneActivity(store, phone, clock(), left);
    clockAt += 120_000;
    phoneActivity(store, phone, clock(), back);
    expect(active()).toBeNull();
  }
  await open();
  for (let minute = 1; minute <= 60; minute++) {
    clockAt += 60_000;
    if (minute % 2) phoneActivity(store, phone, clock(), "touch");
    else renewPasskeyLease(store, { ...phone, id: active()?.id ?? "", now: clock() });
    expect(!!active()).toBe(minute < 60);
  }
  await open();
  await handlers.passkeyLock(phone);
  expect(active()).toBeNull();
  await open();
  clockAt += 20_000;
  expect(active()?.session).toBe(true);
  clockAt--;
  expect(active()).toBeNull();
  let elapsed = 0;
  const locked: string[] = [];
  observePhoneSessions(store, { tick: () => elapsed, locked: (_, device) => locked.push(device!) });
  await open();
  const original = active()!.id;
  elapsed += 900_000;
  clockAt += 1;
  expect(active()).toBeNull();
  expect(locked).toEqual([phone.deviceId]);
  await open();
  clockAt += 60_000;
  const before = active()!.expiresAtMs;
  renewPasskeyLease(store, { ...phone, id: original, now: clock() });
  expect(active()!.expiresAtMs).toBe(before);
  for (const minutes of [15, 480] as const) {
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes, by: "alex", via: "mac", now: clock() }));
    const ch = await handlers.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    expect(ch).toMatchObject({ binding: { hardMinutes: Math.min(minutes, 60) } });
    await handlers.passkeyUnlock(phone, { coverage: 1, challenge: ch.challenge, assertion: assertionPayload(key, ch.challenge, handle()) });
    clockAt += 14 * 60_000;
    phoneActivity(store, phone, clock(), "touch");
    clockAt += 60_000;
    expect(active() !== null).toBe(minutes === 480);
  }
});

describe("each phone's approvals setting, kept on the Mac", () => {
  test("a pairing from before v193 keeps the workspace's window (never loosened by the upgrade); a set one is the phone's own", () => {
    setPasskeyApprovalWindowMinutes(store, 15);
    const old = pairPhone("dev-old"), other = pairPhone("dev-new");
    expect(phoneApprovalPolicyOf(store, old.deviceId)).toEqual({ minutes: 15, source: "workspace" });
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: other.deviceId, minutes: 480, by: "alex", via: "mac", now: clock() }));
    expect(deviceApprovalWindowMinutes(store, other.deviceId)).toBe(480);
    // Per phone: the other one is untouched.
    expect(deviceApprovalWindowMinutes(store, old.deviceId)).toBe(15);
    expect(store.handle.prepare("SELECT outcome, detail FROM action_ledger WHERE action = 'phone approvals changed'").all())
      .toEqual([{ outcome: "fixed 15 min → renewable 480 min", detail: "device dev-new · mac" }]);
  });

  test("passkey.policy: asking more often needs nothing; asking less often without a live passkey is refused; with one it sticks", async () => {
    const phone = pairPhone("dev-a"), handlers = actions(), key = simulatedPasskey();
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    expect(await handlers.passkeyPolicy(phone, { minutes: 0 })).toMatchObject({ ok: true, policy: { minutes: 0, source: "phone", words: "Ask every time" } });
    expect(await codeOf(() => handlers.passkeyPolicy(phone, { minutes: 60 }))).toBe("passkey_step_up_required");
    expect(deviceApprovalWindowMinutes(store, phone.deviceId)).toBe(0);
    // A challenge for another setting doesn't stand in for this one.
    const wrong = await handlers.approvalChallenge(phone, { verb: "policy", minutes: 15 }) as { challenge: string };
    expect(await codeOf(() => handlers.passkeyPolicy(phone, { minutes: 480, challenge: wrong.challenge, assertion: assertionPayload(key, wrong.challenge, handle()) }))).toBe("passkey_failed");
    const asked = await handlers.approvalChallenge(phone, { verb: "policy", minutes: 480 }) as { challenge: string };
    expect(await handlers.passkeyPolicy(phone, { minutes: 480, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) }))
      .toMatchObject({ ok: true, policy: { minutes: 480, words: "Ask once every 8 hours" } });
    expect(await handlers.passkeyStatus(phone)).toMatchObject({ windowMinutes: 480, policy: { minutes: 480, source: "phone" } });
  });

  test("Ask every time: an unlock opens nothing; a window renews by use and lapses after its span", async () => {
    const phone = pairPhone("dev-a"), handlers = actions(), key = simulatedPasskey();
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 0, by: "alex", via: "phone", now: clock() }));
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    expect(await codeOf(() => handlers.approvalChallenge(phone, { verb: "unlock" }))).toBe("approvals_window_off");
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 15, by: "alex", via: "mac", now: clock() }));
    const asked = await handlers.approvalChallenge(phone, { verb: "unlock" }) as { challenge: string };
    await handlers.passkeyUnlock(phone, { challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) });
    expect(activePasskeyLease(store, phone.deviceId, "alex", clock())).not.toBeNull();
    clockAt += 16 * 60_000;
    expect(activePasskeyLease(store, phone.deviceId, "alex", clock())).toBeNull();
  });
});

describe("acts a phone may do only while its approvals are unlocked (re-proved in the write)", () => {
  test("task.unhold: refused without the window (whatever the phone says), needs the exact hold; with the window it releases that hold", async () => {
    const phone = pairPhone("dev-u"), handlers = actions(), key = simulatedPasskey(), w = work();
    const { refId } = taskWithRun("t-hold");
    store.hold(refId, "Waiting on API key", null, clock());
    const holdId = store.activeHolds(refId, clock())[0]!.id;
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    expect(await codeOf(() => w.call(phone, "task.unhold", { task: "t-hold", hold: holdId, idempotencyKey: KEY(1) }))).toBe("passkey_step_up_required");
    expect(await codeOf(() => w.call(phone, "task.unhold", { task: "t-hold", hold: holdId, confirm: true, idempotencyKey: KEY(2) }))).toBe("invalid_params");
    expect(store.activeHolds(refId, clock())).toHaveLength(1);
    const asked = await handlers.approvalChallenge(phone, { verb: "unlock" }) as { challenge: string };
    await handlers.passkeyUnlock(phone, { challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) });
    expect(await codeOf(() => w.call(phone, "task.unhold", { task: "t-hold", idempotencyKey: KEY(3) }))).toBe("invalid_params");
    expect(await w.call(phone, "task.unhold", { task: "t-hold", hold: holdId, idempotencyKey: KEY(4) })).toMatchObject({ released: true });
    expect(store.activeHolds(refId, clock())).toHaveLength(0);
    store.setTaskState("t-hold", "done", clock());
    store.hold(refId, "Check the result", null, clock());
    const doneHold = store.activeHolds(refId, clock())[0]!.id;
    expect(await w.call(phone, "task.unhold", { task: "t-hold", hold: doneHold, idempotencyKey: KEY(5) })).toMatchObject({ released: true });
    expect(store.getTask("t-hold")?.state).toBe("done");
    store.holdOwned({ taskRef: refId, ownerKind: "operator", ownerId: `project-delete:${refId}`, until: null, reason: "Deleting" }, clock());
    const lock = store.activeHolds(refId, clock())[0]!;
    expect(await codeOf(() => w.call(phone, "task.unhold", { task: "t-hold", hold: lock.id, idempotencyKey: KEY(6) }))).toBe("stale_hold");
    expect(store.activeHolds(refId, clock())).toEqual([lock]);
  });

  test("blocker and protected waivers require a live passkey bound to the candidate and note even in a session", async () => {
    const phone = pairPhone("dev-waive"), a = actions(), key = simulatedPasskey(), w = work();
    await enrollAndUnlock(a, phone, key, handle(), { unlock: false });
    const unlock = await a.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await a.passkeyUnlock(phone, { coverage: 1, challenge: unlock.challenge, assertion: assertionPayload(key, unlock.challenge, handle()) });
    for (const [index, severity] of (["HIGH", "MEDIUM"] as const).entries()) {
      if (index) clockAt += 60_000;
      const task = "waive-" + index, { runId: run, digest } = taskWithRun(task), head = "c".repeat(40);
      store.recordOutcomeFacts(run, { headRevision: head, handoff: "Totals updated." });
      store.finishRun(run, { outcome: "built", committed: true, now: clock() });
      store.setTaskState(task, "done", clock());
      const sent = sendFinding(store, { taskId: task, source: "build-review", severity, run, by: "alex",
        invariantClass: index ? "trust-boundary" : "functional", invariantClassOrigin: "host", summary: "Check totals." }, clock());
      if (!sent.ok) throw Error(sent.message);
      expect(escalateFindingToPerson(store, sent.id, "alex", "Confirm totals.", clock()).ok).toBe(true);
      const fields = { task, run, head, digest, finding: sent.id, round: sent.round, note: "Totals match the receipt." };
      const challenge = (patch: object) => a.approvalChallenge(phone, { verb: "flow", action: "finding.close", ...fields, ...patch });
      if (!index) {
        for (const fields of [{ head: "d".repeat(40) }, { run: run + 1 }, { round: sent.round + 1 }]) {
          expect(await codeOf(() => challenge(fields))).toBe("stale_task");
        }
        const other = sendFinding(store, { taskId: task, source: "person", by: "bea", summary: "Check prices." }, clock());
        if (!other.ok) throw Error(other.message);
        expect(escalateFindingToPerson(store, other.id, "bea", "Confirm prices.", clock()).ok).toBe(true);
        expect(await codeOf(() => challenge({ finding: other.id }))).toBe("not_found");
      }
      const pending = await challenge({}) as { challenge: string };
      const ask = await a.approvalChallenge(phone, { verb: "flow", action: "finding.close", ...fields }) as { challenge: string; sessionEligible?: boolean };
      expect(ask.sessionEligible).not.toBe(true);
      const change = { ...fields, challenge: ask.challenge, idempotencyKey: KEY(index + 1) };
      await expect(w.call(phone, "finding.close", { ...change, assertion: { useFreshSession: true } })).rejects.toMatchObject({ code: "passkey_step_up_required" });
      expect(getPasskeyChallenge(store.handle, ask.challenge)?.consumedAt).toBeFalsy();
      const signed = { ...change, assertion: assertionPayload(key, ask.challenge, handle()) };
      await expect(w.call(phone, "finding.close", { ...signed, note: "Different note." })).rejects.toMatchObject({ code: "passkey_failed" });
      expect(await w.call(phone, "finding.close", signed)).toMatchObject({ ok: true });
      expect(await w.call(phone, "finding.close", signed)).toMatchObject({ replayed: true });
      await expect(w.call(phone, "finding.close", { ...fields, challenge: pending.challenge, idempotencyKey: KEY(index + 10),
        assertion: assertionPayload(key, pending.challenge, handle()) })).rejects.toMatchObject({ code: "not_found" });
      expect(getPasskeyChallenge(store.handle, ask.challenge)?.consumedAt).toBeTruthy();
    }
  });

  test("an irreversible answer: a forged confirm:true without the window is refused; inside it, it's answered as the phone's; reversible honors Ask every time", async () => {
    const phone = pairPhone("dev-q"), handlers = actions(), key = simulatedPasskey(), w = work();
    const { runId } = taskWithRun("t-q");
    const decision = store.saveDecision({ run: runId, urgency: "blocking", recap: "r", question: "Drop it?", recommendation: "drop",
      options: [{ id: "drop", label: "Drop now", consequence: "Cannot undo", reversible: false }, { id: "keep", label: "Keep", consequence: "Disk", reversible: true }] }, clock());
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    expect(await codeOf(() => w.call(phone, "decision.answer", { decision, choice: "drop", confirm: true, idempotencyKey: KEY(10) }))).toBe("passkey_step_up_required");
    expect(store.getDecision(decision)!.state).toBe("open");
    const asked = await handlers.approvalChallenge(phone, { verb: "unlock" }) as { challenge: string };
    await handlers.passkeyUnlock(phone, { challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) });
    expect(await w.call(phone, "decision.answer", { decision, choice: "drop", confirm: true, idempotencyKey: KEY(11) })).toMatchObject({ choice: "drop" });
    expect(store.getDecision(decision)).toMatchObject({ state: "answered", answeredVia: "phone" });
    const second = taskWithRun("t-q2");
    const easy = store.saveDecision({ run: second.runId, urgency: "blocking", recap: "r", question: "Which?", recommendation: "a",
      options: [{ id: "a", label: "A", consequence: "a", reversible: true }] }, clock());
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 0, by: "alex", via: "phone", now: clock() }));
    const params = { decision: easy, choice: "a", idempotencyKey: KEY(12) };
    expect(await codeOf(() => w.call(phone, "decision.answer", params))).toBe("passkey_step_up_required");
    const body = JSON.stringify(params), salt = "s".repeat(32);
    const digest = createHash("sha256").update([salt, "decision.answer", body].join("\n")).digest("hex");
    const { challenge } = await handlers.approvalChallenge(phone, { verb: "policy", action: "phone", digest }) as { challenge: string };
    const phoneAct = { body, salt, challenge, assertion: assertionPayload(key, challenge, handle()) };
    const send = (body: string) => w.call(phone, "decision.answer", phoneParams("decision.answer", { phoneAct: { ...phoneAct, body } }));
    expect(await codeOf(() => send(body + " "))).toBe("passkey_step_up_required");
    expect(await send(body)).toMatchObject({ choice: "a" });
    expect(await send(body)).toMatchObject({ choice: "a" });
    expect(activePasskeyLease(store, phone.deviceId, phone.accountName, clock())).toBeNull();
  });

  test("a session expiring after review leaves the exact task confirmation and retry key usable once", async () => {
    const phone = pairPhone("dev-expiry"), a = actions(), key = simulatedPasskey(), task = "waiting";
    store.createTask({ id: task, title: "Review totals" }, clock());
    const ref = store.lookupRef(task)!.id;
    store.placeTask(ref, repo, {}, clock());
    store.hold(ref, "Waiting", null, clock());
    await enrollAndUnlock(a, phone, key, handle(), { coverage: 1 });
    clockAt += 899_999;
    const { id: target, digest } = phoneHold(store, ref, repo, clock())!.offer;
    const fields = { action: "release-hold", task, target, digest };
    const request = await a.approvalChallenge(phone, { ...fields, verb: "flow" }) as { challenge: string };
    expect(request).toMatchObject({ sessionEligible: true });
    const submit = (assertion: unknown) => a.taskRespond(phone, { ...fields, challenge: request.challenge, idempotencyKey: KEY(22), assertion });
    clockAt++;
    await expect(submit({ useFreshSession: true })).rejects.toMatchObject({ code: "passkey_step_up_required" });
    expect(store.activeHolds(ref, clock())).toHaveLength(1);
    expect(getPasskeyChallenge(store.handle, request.challenge)?.consumedAt).toBeNull();
    const proof = assertionPayload(key, request.challenge, handle());
    expect(await submit(proof)).toEqual({ ok: true });
    expect(store.activeHolds(ref, clock())).toHaveLength(0);
    expect(await submit(proof)).toEqual({ ok: true });
  });

  test("the window lapses server-side: an act after it is refused even though the phone unlocked earlier", async () => {
    const phone = pairPhone("dev-l"), handlers = actions(), key = simulatedPasskey(), w = work();
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 15, by: "alex", via: "phone", now: clock() }));
    const { refId } = taskWithRun("t-lapse");
    store.hold(refId, "Waiting", null, clock());
    const holdId = store.activeHolds(refId, clock())[0]!.id;
    await enrollAndUnlock(handlers, phone, key, handle());
    clockAt += 16 * 60_000;
    expect(await codeOf(() => w.call(phone, "task.unhold", { task: "t-lapse", hold: holdId, idempotencyKey: KEY(20) }))).toBe("passkey_step_up_required");
    expect(store.activeHolds(refId, clock())).toHaveLength(1);
  });
});

describe("retry from the phone", () => {
  test("needs the exact build and plan it was pressed on, and never renews a person's fast-start window", async () => {
    const phone = pairPhone("dev-r"), w = work(), handlers = actions(), key = simulatedPasskey();
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    const ready = taskWithRun("t-check"), head = "a".repeat(40);
    store.recordOutcomeFacts(ready.runId, { headRevision: head });
    store.finishRun(ready.runId, { outcome: "built", committed: true, now: clock() });
    store.setTaskState("t-check", "done", clock());
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, clock());
    const fields = { task: "t-check", run: ready.runId, kind: "full", head, digest: ready.digest, idempotencyKey: KEY(32) };
    const retry = (patch: object) => w.call(phone, "task.result.retry", { ...fields, ...patch });
    expect(await codeOf(() => retry({}))).toBe("passkey_step_up_required");
    const { challenge } = await handlers.approvalChallenge(phone, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await handlers.passkeyUnlock(phone, { coverage: 1, challenge, assertion: assertionPayload(key, challenge, handle()) });
    expect(await codeOf(() => retry({ head: "b".repeat(40) }))).toBe("stale_task");
    expect(await codeOf(() => retry({ kind: "review", attempt: 1 }))).toBe("stale_task");
    expect(await retry({})).toMatchObject({ ok: true });
    expect(await retry({})).toMatchObject({ replayed: true });
    const { refId, runId, digest } = taskWithRun("t-fail");
    store.finishRun(runId, { outcome: "failed", reason: "test timeout", now: clock() });
    store.handle.prepare("UPDATE task SET state = 'failed' WHERE id = ?").run("t-fail");
    store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(clock().toISOString(), refId);
    const until = new Date(T0.getTime() + 5 * 60_000).toISOString();
    store.handle.prepare("UPDATE task_ref SET fast_start_until = ? WHERE id = ?").run(until, refId);
    expect(await codeOf(() => w.call(phone, "task.requeue", { task: "t-fail", idempotencyKey: KEY(30) }))).toBe("invalid_params");
    expect(await w.call(phone, "task.requeue", { task: "t-fail", run: runId, digest, idempotencyKey: KEY(31) })).toMatchObject({ requeued: true });
    expect(store.handle.prepare("SELECT fast_start_until FROM task_ref WHERE id = ?").get(refId)?.["fast_start_until"]).toBe(until);
  });
});

describe("the window's bounds (Codex final #2, #3, #4)", () => {
  async function unlockedPhone(policyMinutes: number, unlockMinutes?: number) {
    const phone = pairPhone("dev-w"), handlers = actions(), key = simulatedPasskey();
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: policyMinutes as never, by: "alex", via: "mac", now: clock() }));
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    const asked = await handlers.approvalChallenge(phone, { verb: "unlock", ...(unlockMinutes === undefined ? {} : { minutes: unlockMinutes }) }) as { challenge: string };
    await handlers.passkeyUnlock(phone, { challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()), ...(unlockMinutes === undefined ? {} : { minutes: unlockMinutes }) });
    return { phone, handlers, key };
  }
  const expiresAt = (deviceId: string) => activePasskeyLease(store, deviceId, "alex", clock())?.expiresAtMs ?? null;

  test("a refused act inside the window doesn't extend it", async () => {
    const { phone, handlers } = await unlockedPhone(15);
    const { digest } = taskWithRun("t-r");
    void digest;
    const opened = expiresAt(phone.deviceId);
    clockAt += 10 * 60_000;
    expect(await codeOf(() => handlers.taskApprove(phone, { task: "t-r", digest: "0".repeat(32), useFreshSession: true, idempotencyKey: crypto.randomUUID() }))).not.toBe("ok");
    expect(expiresAt(phone.deviceId)).toBe(opened);
  });

  test("renewal by use stops at the absolute bound: twice the window from the passkey that opened it", async () => {
    const { phone } = await unlockedPhone(15);
    const openedAt = clockAt;
    clockAt = openedAt + 10 * 60_000;
    renewPasskeyLease(store, { ...phone, id: activePasskeyLease(store, phone.deviceId, "alex", clock())!.id, now: clock() });
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 25 * 60_000);
    clockAt = openedAt + 20 * 60_000;
    renewPasskeyLease(store, { ...phone, id: activePasskeyLease(store, phone.deviceId, "alex", clock())!.id, now: clock() });
    // Not +35: the window can't run past twice its 15 minutes from the passkey that opened it.
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 30 * 60_000);
    clockAt = openedAt + 29 * 60_000;
    renewPasskeyLease(store, { ...phone, id: activePasskeyLease(store, phone.deviceId, "alex", clock())!.id, now: clock() });
    clockAt = openedAt + 30 * 60_000;
    expect(activePasskeyLease(store, phone.deviceId, "alex", clock())).toBeNull();
  });

  test("an act that rode the window and committed renews it (and only then)", async () => {
    const { phone } = await unlockedPhone(15);
    const openedAt = clockAt;
    const { refId } = taskWithRun("t-renew");
    store.hold(refId, "Waiting", null, clock());
    const holdId = store.activeHolds(refId, clock())[0]!.id;
    clockAt = openedAt + 10 * 60_000;
    expect(await codeOf(() => work().call(phone, "task.unhold", { task: "t-renew", hold: holdId + 99, idempotencyKey: KEY(90) }))).toBe("stale_hold");
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 15 * 60_000);
    expect(await work().call(phone, "task.unhold", { task: "t-renew", hold: holdId, idempotencyKey: KEY(91) })).toMatchObject({ released: true });
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 25 * 60_000);
  });

  test("an unlock signed for 1 minute opens 1 minute under a 60-minute setting, and renewal keeps that restriction", async () => {
    const { phone } = await unlockedPhone(60, 1);
    const openedAt = clockAt;
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 60_000);
    clockAt += 30_000;
    renewPasskeyLease(store, { ...phone, id: activePasskeyLease(store, phone.deviceId, "alex", clock())!.id, now: clock() });
    expect((expiresAt(phone.deviceId) ?? Infinity) <= openedAt + 2 * 60_000).toBe(true);
  });

  test("a phone from before v193 (a fixed workspace window) can't become a renewable window without a live passkey, even at the same minutes", async () => {
    const phone = pairPhone("dev-legacy"), handlers = actions(), key = simulatedPasskey();
    await enrollAndUnlock(handlers, phone, key, handle(), { unlock: false });
    expect(phoneApprovalPolicyOf(store, phone.deviceId)).toEqual({ minutes: 60, source: "workspace" });
    expect(await codeOf(() => handlers.passkeyPolicy(phone, { minutes: 60 }))).toBe("passkey_step_up_required");
    expect(phoneApprovalPolicyOf(store, phone.deviceId).source).toBe("workspace");
    // Asking every time is tighter whatever it was.
    expect(await handlers.passkeyPolicy(phone, { minutes: 0 })).toMatchObject({ ok: true });
    expect(store.handle.prepare("SELECT outcome FROM action_ledger WHERE action = 'phone approvals changed'").all()).toEqual([{ outcome: "fixed 60 min → every time" }]);
  });
});


test("only the current owner can show commands, once per signed choice even with an unlocked phone", async () => {
  const phone = pairPhone("dev-commands"), other = pairPhone("dev-other"), handlers = actions(), key = simulatedPasskey();
  await enrollAndUnlock(handlers, phone, key, handle());
  const project = canvasProjectId(repo, canvasIdKey(store));
  const all = { action: "commands", project: "all", on: true, inherit: false };
  const one = { ...all, project };
  const sign = async (terms: typeof all) => {
    const asked = await handlers.approvalChallenge(phone, { verb: "policy", ...terms }) as { challenge: string };
    const title = terms.project === "all" ? "All projects" : "app";
    expect(asked).toMatchObject({ freshApproved: false, binding: { ...terms, title },
      wording: title + (terms.inherit ? ": use the default and show" : ": show") + " commands and output for new runs" });
    return { ...terms, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) };
  };
  const submit = (params: Record<string, unknown>, actor = phone) => codeOf(() => handlers.passkeyPolicy(actor, params));
  expect(await handlers.passkeyStatus(phone)).toMatchObject({ commands: { on: false, projects: [] } });
  expect(await submit(all)).toBe("passkey_step_up_required");
  expect(await submit({ ...all, useFreshSession: true })).toBe("invalid_params");
  expect(await submit({ ...one, project: repo, on: false })).toBe("not_found");
  expect(await submit({ ...one, on: false })).toBe("ok");
  const altered = await sign(all);
  expect(await submit({ ...altered, project })).toBe("passkey_failed");
  expect.soft(await submit(altered)).toBe("passkey_failed");
  const signed = await sign(all);
  expect(await submit(signed, other)).toBe("passkey_failed");
  expect(await submit(signed, { ...phone, workspaceId: "elsewhere" })).toBe("refused");
  expect(await submit(signed)).toBe("ok");
  expect(await handlers.passkeyStatus(phone)).toMatchObject({ commands: { on: true, projects: [{ id: project, name: "app", on: false }] } });
  expect(liveCommandsShown(store, repo)).toBe(false);
  const reset = { ...one, inherit: true };
  expect(await submit({ ...reset, on: false })).toBe("changed");
  expect(await submit(reset)).toBe("passkey_step_up_required");
  const stale = await sign(reset);
  expect(await submit({ ...all, on: false })).toBe("ok");
  expect(await submit(stale)).toBe("changed");
  expect(await submit(await sign(all))).toBe("ok");
  expect.soft(await submit(stale)).toBe("passkey_failed");
  expect(await submit({ ...await sign(reset), inherit: false })).toBe("passkey_failed");
  const approved = await sign(reset);
  expect(await submit(approved)).toBe("ok");
  expect(savedCommands(store, repo)).toBeNull();
  expect(liveCommandsShown(store, repo)).toBe(true);
  expect(await submit({ ...all, on: false })).toBe("ok");
  expect(await submit(signed)).toBe("passkey_failed");
  expect(await submit(await sign(all))).toBe("ok");
  const pending = await sign(all);
  expect(addApprover(store, "bea", clock(), { name: "alex", token }).ok).toBe(true);
  expect(liveCommandsShown(store, repo)).toBe(false);
  const status = await handlers.passkeyStatus(phone) as { commands: { notice: string } };
  expect(status).toMatchObject({ commands: { on: false, canEnable: false, notice: expect.any(String) } });
  const operator = pairPhone("dev-operator", "bea");
  expect(await handlers.passkeyStatus(operator)).toMatchObject({ commands: { on: false, canEnable: false, notice: null } });
  const dismiss = { action: "commands", dismiss: status.commands.notice };
  expect(await submit(dismiss, operator)).toBe("changed");
  expect(await submit(dismiss)).toBe("ok");
  expect(await submit(dismiss)).toBe("changed");
  expect(store.setAccountProjects("bea", [repo], "alex", clock()).ok).toBe(true);
  const bea = pairPhone("dev-bea", "bea");
  expect(await handlers.passkeyStatus(bea)).not.toHaveProperty("commands");
  expect(await submit(pending, bea)).toBe("refused");
  expect(await submit(pending)).toBe("refused");
  expect(await submit({ ...all, on: false })).toBe("ok");
  expect(store.revokeAccount("bea", "alex", clock()).ok).toBe(true);
  expect(await submit(pending)).toBe("passkey_failed");
  expect(liveCommandsShown(store, repo)).toBe(false);
});

test("Fast signs its own exact preview, ends the window and restores the phone's saved 8 hours", async () => {
  const { setOwnerMode } = await import("../owner-mode.js");
  setOwnerMode(store, "fast", "alex", clock());
  const phone = pairPhone("dev-fast"), handlers = actions(), key = simulatedPasskey();
  store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 480, by: "alex", via: "mac", now: clock() }));
  await enrollAndUnlock(handlers, phone, key, handle());
  const status = async () => (await handlers.passkeyStatus(phone) as { fast: { on: boolean; digest: string } }).fast;
  const first = await status();
  const params = { action: "fast", on: true, digest: first.digest };
  const ordinary = await handlers.approvalChallenge(phone, { verb: "policy", minutes: 60 }) as { challenge: string };
  expect(await codeOf(() => handlers.passkeyPolicy(phone, { ...params, challenge: ordinary.challenge, assertion: assertionPayload(key, ordinary.challenge, handle()) }))).toBe("passkey_failed");
  expect((await status()).on).toBe(false);
  for (const on of [true, false]) {
    const terms = { ...params, on, digest: (await status()).digest };
    const asked = await handlers.approvalChallenge(phone, { verb: "policy", ...terms }) as { challenge: string; freshApproved: boolean };
    expect(asked.freshApproved).toBe(false);
    const signed = { ...terms, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle()) };
    expect(await handlers.passkeyPolicy(phone, signed)).toMatchObject({ ok: true, policy: { minutes: on ? 60 : 480 } });
    expect((await status()).on).toBe(on);
    expect(activePasskeyLease(store, phone.deviceId, "alex", clock())).toBeNull();
    expect(await codeOf(() => handlers.passkeyPolicy(phone, signed))).toBe("changed");
  }
});

test("task filing actions need the phone window, current family and a distinct receipt for each operation", async () => {
  const phone = pairPhone("dev-archive"), w = work(), task = "t-archive";
  store.createTask({ id: task, title: "Later" }, clock());
  store.placeTask(store.lookupRef(task)!.id, repo, {}, clock());
  const fields = (n: number) => ({ task, stamp: familyStamp(store, task, r => r === repo), idempotencyKey: KEY(n) });
  const first = fields(1);
  expect(await codeOf(() => w.call(phone, "task.archive", first))).toBe("passkey_step_up_required");
  await enrollAndUnlock(actions(), phone, simulatedPasskey(), handle());
  expect(await w.call(phone, "task.archive", first)).toMatchObject({ ok: true });
  expect(await w.call(phone, "task.archive", first)).toMatchObject({ replayed: true });
  expect(await codeOf(() => w.call(phone, "task.delete", first))).toBe("idempotency_key_conflict");
  expect(await codeOf(() => w.call(phone, "task.restore", { ...first, idempotencyKey: KEY(2) }))).toBe("stale_task");
  expect(await w.call(phone, "task.restore", fields(3))).toMatchObject({ ok: true });
  expect(await w.call(phone, "task.delete", fields(4))).toMatchObject({ ok: true });
  expect(store.handle.prepare("SELECT reason FROM task_archive").get()).toEqual({ reason: "Deleted from iPhone" });
  expect(store.getTask(task)?.title).toBe("Later");
  // Restoring can restart work, so it keeps the write limit; putting away doesn't use it up.
  for (let n = 5; n < 13; n += 2) {
    expect(await w.call(phone, "task.restore", fields(n))).toMatchObject({ ok: true });
    expect(await w.call(phone, "task.archive", fields(n + 1))).toMatchObject({ ok: true });
  }
  expect(await codeOf(() => w.call(phone, "task.restore", fields(13)))).toBe("rate_limited");

  const every = pairPhone("dev-every"), a = actions(), key = simulatedPasskey();
  await enrollAndUnlock(a, every, key, handle(), { unlock: false });
  await a.passkeyPolicy(every, { minutes: 0 });
  const other = "t-later";
  store.createTask({ id: other, title: "Next" }, clock());
  const ref = store.lookupRef(other)!.id;
  store.placeTask(ref, repo, {}, clock());
  const once = async (action: string, fields: Record<string, unknown>, index: number) => {
    const change = { task: other, ...fields };
    const ask = await a.approvalChallenge(every, { verb: "flow", action, ...change }) as { challenge: string; sessionEligible?: boolean };
    expect(ask.sessionEligible).toBe(true);
    const signed = { ...change, challenge: ask.challenge, assertion: assertionPayload(key, ask.challenge, handle()), idempotencyKey: KEY(index) };
    expect(await w.call(every, action, signed)).toMatchObject({ ok: true });
    expect(activePasskeyLease(store, every.deviceId, "alex", clock())).toBeNull();
  };
  const goal = "Round totals";
  const scope = propose(store, { taskId: other, goal, touches: ["src/" + "a".repeat(200)],
    acceptance: [{ id: "total", statement: "Totals match", how: null, evidence: ["check"] }], now: clock() });
  store.requestPlan(ref, clock());
  await once("task.scope", { source: scope.digest, goal, paths: "src/", exclusions: "", requirements: ["Totals match"] }, 14);
  const finding = sendFinding(store, { taskId: other, source: "person", by: "alex", summary: "Rounding down." }, clock());
  if (!finding.ok) throw Error(finding.message);
  expect(escalateFindingToPerson(store, finding.id, "alex", "Round down?", clock()).ok).toBe(true);
  await once("finding.close", { finding: finding.id, round: finding.round, note: "Round down." }, 15);
  await once("task.archive", { stamp: familyStamp(store, other, r => r === repo) }, 16);

  clockAt += 60_000; // The preceding restore loop exhausted this minute’s write allowance.
  const filing = (index: number) => ({ task: other, stamp: familyStamp(store, other, r => r === repo), idempotencyKey: KEY(index) });
  const confirm = async (method: string, params: ReturnType<typeof filing>) => {
    const body = JSON.stringify(params), salt = "f".repeat(32);
    const digest = createHash("sha256").update([salt, method, body].join("\n")).digest("hex");
    const { challenge } = await a.approvalChallenge(every, { verb: "policy", action: "phone", digest }) as { challenge: string };
    const phoneAct = { body, salt, challenge, assertion: assertionPayload(key, challenge, handle()) };
    return w.call(every, method, phoneParams(method, { phoneAct }));
  };
  await expect(w.call(every, "task.restore", filing(17))).rejects.toMatchObject({ live: true });
  expect(await confirm("task.restore", filing(17))).toMatchObject({ ok: true });
  expect(activePasskeyLease(store, every.deviceId, "alex", clock())).toBeNull();

  store.transact(() => setPhoneApprovalPolicy(store, { deviceId: every.deviceId, minutes: 15, by: "alex", via: "mac", now: clock() }));
  const opened = await a.approvalChallenge(every, { verb: "unlock", coverage: 1 }) as { challenge: string };
  await a.passkeyUnlock(every, { coverage: 1, challenge: opened.challenge, assertion: assertionPayload(key, opened.challenge, handle()) });
  const edit = filing(18);
  const ask = await a.approvalChallenge(every, { verb: "flow", action: "task.archive", ...edit }) as { challenge: string };
  expect(ask).toMatchObject({ sessionEligible: true });
  const archive = { ...edit, challenge: ask.challenge, assertion: { useFreshSession: true } };
  expect(await w.call(every, "task.archive", archive)).toMatchObject({ ok: true });
  expect(getPasskeyChallenge(store.handle, ask.challenge)?.consumedAt).toBe(clock().toISOString());
  expect(await w.call(every, "task.restore", filing(19))).toMatchObject({ ok: true });
  store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", clock());
  await expect(w.call(every, "task.delete", filing(20))).rejects.toMatchObject({ live: true });
  expect(await confirm("task.delete", filing(20))).toMatchObject({ ok: true });
});

describe("one terminal approval per writer", () => {
  async function fixture() {
    const f = phoneTerminal(store, clock);
    const p = pairPhone("dev-terminal"), key = simulatedPasskey();
    await enrollAndUnlock(actions(), p, key, handle());
    f.enable();
    const connection = new TerminalConnection(f.handlers, p, null, () => clockAt, () => true);
    const call = async (method: string, args: Record<string, unknown>) =>
      (await connection.call(`terminal.${method}.v1`, args, () => true)).result;
    const sign = async (params: Record<string, unknown>) => {
      const { binding, challenge } = await call("challenge", params) as { binding: { operation: string; scopeDigest: string }; challenge: string };
      return { operation: binding.operation, scopeDigest: binding.scopeDigest, challenge, assertion: assertionPayload(key, challenge, handle()) };
    };
    const frames: CompanionFrame[] = [], errors: string[] = [];
    const pacing = { allow: true };
    const attach = (terminal: string, operation?: string, retainRevision?: number) => {
      const stream = connection.attach({ terminal, ...(operation ? { operation } : {}), ...(retainRevision !== undefined ? { retainRevision } : {}) }, {
        now: () => clockAt, backlog: () => 0, abort: reason => errors.push(reason),
        wake: () => stream.pump(3, () => pacing.allow, frame => { frames.push(frame); return true; }),
      });
      stream.attach();
      return stream;
    };
    return { ...f, p, key, call, sign, connection, frames, errors, attach, pacing };
  }

  test("watch requires current pairing, operator, generation, phone access and the exact approved relay", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers, relay = "wss://relay.example.test";
      f.enable(relay);
      const read = (p = f.p, route: string | null = null) => access.read(p, route, f.project());
      expect(read()).toMatchObject({ level: "watch", revision: 0, inherited: true });
      expect(read(f.p, relay).level).toBe("watch");
      // Another operator's relay is not this phone owner's choice, and saving an exception doesn't make it so.
      f.enable(relay, "someone-else");
      expect(read().level).toBe("watch");
      expect(await codeOf(() => read(f.p, relay))).toBe("not_found");
      expect(access.options(f.p)[0]).toMatchObject({ before: "watch", previousRelay: null });
      f.enable(relay);
      const initial = access.options(f.p)[0]!;
      const denied = async (p: PairedDevicePrincipal, route: string | null = null) => {
        const connection = new TerminalConnection(f.handlers, p, route, () => clockAt, () => true);
        const edit = { device: p.deviceId, principal: initial.principal, revision: 0, before: "watch", previousRelay: relay,
          level: "off", relay: "", exceptions: {} };
        expect(connection.offersSettings()).toBe(false);
        expect(await codeOf(() => read(p, route))).toBe("not_found");
        for (const [method, params] of [["terminal.settings.v1", {}], ["terminal.save.v1", { edit }]] as const) {
          await expect(connection.call(method, params, () => true)).rejects.toMatchObject({ code: "not_found" });
        }
      };
      await denied(f.p, relay + ".other");
      await denied({ ...f.p, deviceId: "unknown" });
      expect(addApprover(store, "reader", clock(), { name: "alex", token }).ok).toBe(true);
      store.handle.prepare("UPDATE approver SET role='viewer' WHERE name='reader'").run();
      await denied(pairPhone("reader-phone", "reader"));
      expect(addApprover(store, "limited", clock(), { name: "alex", token }).ok).toBe(true);
      const earlier = pairPhone("first", "limited");
      expect(store.setAccountProjects("limited", [f.repo], "alex", clock()).ok).toBe(true);
      await denied(pairPhone("second", "limited"));
      expect(store.setAccountProjects("limited", null, "alex", clock()).ok).toBe(true);
      await denied(earlier);
      store.handle.prepare("UPDATE companion_access SET enabled=0 WHERE singleton=1").run();
      await denied(f.p);
      f.enable();
      await denied(f.p, relay);
      expect(revokePairedDeviceRecord(store.handle, f.p.deviceId, clock())).toBe(true);
      await denied(f.p);
      expect(store.handle.prepare("SELECT * FROM terminal_grant").get()).toBeUndefined();
    } finally { await f.stop(); }
  });

  test("a project-only choice keeps every other project off, but a first exception preserves the new default", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers, relay = "wss://relay.example.test";
      f.enable(relay);
      const other = access.options(f.p)[2]!.project;
      for (const level of ["watch", "control", "off", "inherit"] as const) {
        const p = pairPhone("existing-" + level);
        const row = access.project(p, f.project());
        // Prior saves with All projects off wrote only this tuple, even when the exception was removed.
        store.handle.prepare("INSERT INTO terminal_grant VALUES (?,?,?,?,?,?)").run(p.deviceId, row.id,
          level === "inherit" ? "inherit" : row.principal, level === "inherit" ? "off" : level, null, level === "watch" ? 1 : 2);
        expect(access.options(p)[0]).toMatchObject({ before: "off", previousRelay: null, revision: 0 });
        expect(access.project(p, row.id).level).toBe(level === "inherit" ? "off" : level);
        expect(access.list(p, relay).projects).toEqual([]);
        expect(await codeOf(() => access.read(p, null, other))).toBe("not_found");
      }
      f.projects.pop();
      expect(await codeOf(() => f.change(f.p, "control", relay, false))).toBe("not_found");
      expect(store.handle.prepare("SELECT 1 FROM terminal_grant WHERE device=? LIMIT 1").get(f.p.deviceId)).toBeUndefined();
      const initial = await f.call("settings", {}) as { principal: string };
      const edit = { device: f.p.deviceId, principal: initial.principal, revision: 0, before: "watch", previousRelay: relay,
        level: "watch", relay, exceptions: { [f.project()]: "off" } };
      expect(await f.call("save", { edit })).toEqual({ saved: true });
      f.projects.push(f.other);
      expect(access.options(f.p)[0]).toMatchObject({ before: "watch", previousRelay: relay, revision: 1 });
      for (const route of [null, relay]) {
        expect(access.read(f.p, route, other)).toMatchObject({ level: "watch", inherited: true });
        expect(await codeOf(() => access.read(f.p, route, f.project()))).toBe("not_found");
      }
      expect(store.handle.prepare("SELECT count(*) AS n FROM terminal_grant WHERE device=?").get(f.p.deviceId)).toEqual({ n: 2 });
      f.enable("wss://new.example.test");
      expect(await codeOf(() => access.read(f.p, "wss://new.example.test", other))).toBe("not_found");
    } finally { await f.stop(); }
  });

  test("a fresh phone signature binds the exact change, including route, project exceptions and device", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers, relay = "wss://relay.example.test";
      f.enable(relay);
      const edit = (level: string, route = "", p = f.p) => {
        const all = access.options(p)[0]!;
        return { device: p.deviceId, principal: all.principal, revision: all.revision, before: all.before,
          previousRelay: all.previousRelay ?? "", level, relay: route, exceptions: {} };
      };
      const sign = async (change: ReturnType<typeof edit>) => {
        const result = await f.call("save", { edit: change }) as { saved: boolean; approval: { challenge: string } };
        expect(result.saved).toBe(false);
        const challenge = result.approval.challenge;
        return { edit: change, challenge, assertion: assertionPayload(f.key, challenge, handle()) };
      };
      const save = (params: Record<string, unknown>) => f.call("save", params);
      await save({ edit: edit("off") });
      expect(await f.call("settings", {})).toMatchObject({ level: "off", relay: "", revision: 1 });
      const watch = await sign(edit("watch"));
      for (const route of [null, relay]) {
        const replay = new TerminalConnection(f.handlers, f.p, route, () => clockAt, () => true);
        const attempt = () => replay.call("terminal.save.v1", watch, () => true);
        await expect(attempt()).rejects.toMatchObject({ code: "passkey_failed" });
        // Isolate each signed field from the separate in-memory challenge check.
        replay["pendingAccess"] = f.connection["pendingAccess"];
        await expect(attempt()).rejects.toMatchObject({ code: "passkey_failed" });
      }
      f.connection["route"] = relay;
      await expect(save(watch)).rejects.toMatchObject({ code: "passkey_failed" });
      f.connection["route"] = null;
      const other = pairPhone("other-device");
      const second = new TerminalConnection(f.handlers, other, null, () => clockAt, () => true);
      await expect(second.call("terminal.save.v1", watch, () => true)).rejects.toMatchObject({ code: "invalid_params" });
      await expect(save({ edit: edit("off", "", other) })).rejects.toMatchObject({ code: "invalid_params" });
      for (const altered of [edit("control"), edit("watch", relay), { ...watch.edit, exceptions: { [f.project()]: "control" } }]) {
        await expect(save({ ...watch, edit: altered })).rejects.toMatchObject({ code: "passkey_failed" });
      }
      expect(access.options(f.p)[0]?.before).toBe("off");
      clockAt += 60_000;
      await expect(save(watch)).rejects.toMatchObject({ code: "passkey_failed" });
      const spent = await sign(edit("watch"));
      expect(consumePasskeyChallenge(store.handle, spent.challenge, clock())).toBe(true);
      await expect(save(spent)).rejects.toMatchObject({ code: "passkey_failed" });
      const good = await sign(edit("watch"));
      await expect(save({ ...good, assertion: watch.assertion })).rejects.toMatchObject({ code: "passkey_failed" });
      expect(await save(good)).toEqual({ saved: true });
      expect(getPasskeyChallenge(store.handle, good.challenge)?.consumedAt).toBe(clock().toISOString());
      await expect(save(good)).rejects.toMatchObject({ code: "not_found" });
      const away = await sign(edit("watch", relay));
      expect(await codeOf(() => access.read(f.p, relay, f.project()))).toBe("not_found");
      await save(away);
      expect(access.read(f.p, relay, f.project()).level).toBe("watch");
      const type = await sign(edit("control", relay));
      f.connection.lock();
      await expect(save(type)).rejects.toMatchObject({ code: "passkey_failed" });
      await save(await sign(edit("control", relay)));
      expect(access.read(f.p, null, f.project()).level).toBe("control");
      const audit = store.handle.prepare("SELECT outcome FROM terminal_audit WHERE action='grant'").all();
      expect(audit).toHaveLength(4);
      expect(audit.every(row => JSON.parse(String(row.outcome)).at(-1) === "phone")).toBe(true);
      await save({ edit: edit("watch", relay) });
      const previousRoute = await sign(edit("control", relay));
      f.enable();
      await expect(save(previousRoute)).rejects.toMatchObject({ code: "not_found" });
      f.enable(relay);
      const changedPolicy = await sign(edit("control", relay));
      store.transact(() => setPhoneApprovalPolicy(store, { deviceId: f.p.deviceId, minutes: 0, by: "alex", via: "mac", now: clock() }));
      await expect(save(changedPolicy)).rejects.toMatchObject({ code: "passkey_failed" });
      const racing = await sign(edit("control", relay));
      f.change(f.p, "off");
      await expect(save(racing)).rejects.toMatchObject({ code: "not_found" });
      expect(getPasskeyChallenge(store.handle, racing.challenge)?.consumedAt).toBeNull();
      expect(access.options(f.p)[0]?.before).toBe("watch");
      expect(await codeOf(() => access.read(f.p, null, f.project()))).toBe("not_found");
      const staleDefault = await sign(edit("control", relay));
      access.change(f.p, { ...access.options(f.p)[0]!, device: f.p.deviceId, level: "off", relay: null }, wider => !wider);
      await expect(save(staleDefault)).rejects.toMatchObject({ code: "not_found" });
      expect(access.options(f.p)[0]?.before).toBe("off");
    } finally { await f.stop(); }
  });

  test("all projects follows visibility, including new projects, and stays bound to one phone and relay", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const relay = "wss://relay.example.test";
      f.enable(relay);
      f.projects.pop();
      const off = (p: PairedDevicePrincipal) => access.change(p, { ...access.options(p)[0]!, device: p.deviceId,
        level: "off", relay: null }, wider => !wider);
      off(f.p);
      const second = pairPhone("second");
      off(second);
      expect(access.list(second, null).projects).toEqual([]);
      expect(addApprover(store, "other", clock(), { name: "alex", token }).ok).toBe(true);
      const third = pairPhone("third", "other");
      off(third);
      const all = access.options(f.p).find(r => r.project === "all projects")!;
      const edit = { ...all, device: f.p.deviceId, level: "watch" as const, relay };
      expect(() => access.change(f.p, edit, wider => !wider)).toThrow();
      expect(access.list(f.p, null).projects).toHaveLength(0);
      access.change(f.p, edit, () => true);
      expect(access.list(f.p, relay).projects).toMatchObject([{ project: f.project(), control: false }]);
      expect(() => access.change(f.p, edit, () => true)).toThrow();
      f.projects.push(f.other);
      expect(access.list(f.p, relay).projects).toHaveLength(2);
      expect(access.list(second, null).projects).toEqual([]);
      expect(access.list(third, null).projects).toEqual([]);
      expect(() => access.list({ ...f.p, accountName: "other" }, null)).toThrow();
      expect(() => access.read(f.p, null, all.project)).toThrow();
      const canOpen = vi.spyOn(store, "accountCanAccess").mockImplementation((_, path) => path !== f.repo);
      expect(access.list(f.p, null).projects).toHaveLength(1);
      expect(() => access.read(f.p, null, f.project())).toThrow();
      canOpen.mockRestore();
      f.enable("wss://different.example.test");
      for (const route of [relay, "wss://different.example.test"]) expect(access.list(f.p, route).projects).toEqual([]);
      expect(store.handle.prepare("SELECT target FROM terminal_audit WHERE action='grant'").get()).toEqual({ target: "all projects" });
    } finally { await f.stop(); }
  });

  test("old grants override both ways, removal needs proof and cannot revive an old revision", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const relay = "wss://relay.example.test";
      f.enable(relay);
      const review = () => access.options(f.p).find(r => r.project === "all projects")!;
      const save = (level: "control" | "watch", choice?: string, confirm = false) =>
        access.change(f.p, { ...review(), device: f.p.deviceId, level, relay: null,
          exceptions: choice ? { [f.project()]: choice } : {} }, wider => !wider || confirm);
      access.change(f.p, { ...review(), device: f.p.deviceId, level: "off", relay: null }, wider => !wider);
      f.change(f.p, "control", relay);
      const old = access.read(f.p, relay, f.project());
      expect(access.list(f.p, null).projects).toHaveLength(1);
      save("watch", undefined, true);
      // The default's away-from-home choice covers exceptions too, so turning it off leaves none reachable by relay.
      expect(() => access.read(f.p, relay, f.project())).toThrow();
      const raised = access.read(f.p, null, f.project());
      expect(raised.level).toBe("control");
      expect(raised.revision).toBeGreaterThan(old.revision);
      save("watch", "watch");
      expect(access.read(f.p, null, f.project()).level).toBe("watch");
      save("control", "off", true);
      expect(() => access.read(f.p, null, f.project())).toThrow();
      const stale = review();
      expect(() => save("control", "inherit")).toThrow();
      expect(review()).toEqual(stale);
      save("control", "inherit", true);
      const inherited = access.read(f.p, null, f.project());
      expect(inherited.level).toBe("control");
      expect(() => access.change(f.p, { ...stale, device: f.p.deviceId, level: "watch", relay: null }, () => true)).toThrow();
      save("control", "off");
      save("control", "inherit", true);
      expect(access.read(f.p, null, f.project()).revision).toBeGreaterThan(inherited.revision);
      save("control", "watch");
      const beforeMove = review();
      renameSync(f.repo, f.repo + "-old");
      mkdirSync(f.repo);
      expect(() => access.read(f.p, null, f.project())).toThrow();
      expect(() => access.change(f.p, { ...beforeMove, device: f.p.deviceId, level: "control", relay: null,
        exceptions: { [f.project()]: "inherit" } }, () => true)).toThrow();
    } finally { await f.stop(); }
  });

  test("saving the choices already in force succeeds, writes nothing and still refuses an old review", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const rows = () => store.handle.prepare("SELECT (SELECT count(*) FROM terminal_grant) AS grants, (SELECT count(*) FROM terminal_audit) AS audits").get();
      f.enable();
      const first = access.options(f.p)[0]!;
      const same = { ...first, device: f.p.deviceId, level: first.before as "watch", relay: first.previousRelay };
      const asked: boolean[] = [];
      access.change(f.p, same, wider => { asked.push(wider); return true; });
      expect(asked).toEqual([false]);
      expect(rows()).toEqual({ grants: 0, audits: 0 });
      expect(() => access.change(f.p, same, () => false)).toThrow();
      access.change(f.p, { ...same, level: "off" }, wider => !wider);
      const saved = rows();
      expect(() => access.change(f.p, same, () => true)).toThrow();
      f.change(f.p, "off");
      const settled = rows();
      f.change(f.p, "off");
      expect(rows()).toEqual(settled);
      expect(saved).toMatchObject({ grants: 1 });
    } finally { await f.stop(); }
  });

  test("saving away-from-home access off again also clears a project whose folder is missing", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const relay = "wss://relay.example.test";
      f.enable(relay);
      const off = () => access.change(f.p, { ...access.options(f.p)[0]!, device: f.p.deviceId, level: "watch", relay: null }, () => true);
      off();
      f.change(f.p, "watch", relay);
      expect(access.read(f.p, relay, f.project()).level).toBe("watch");
      renameSync(f.repo, f.repo + "-away");
      off();
      renameSync(f.repo + "-away", f.repo);
      expect(() => access.read(f.p, relay, f.project())).toThrow();
      expect(access.read(f.p, null, f.project()).level).toBe("watch");
    } finally { await f.stop(); }
  });

  test("an exception follows the default relay, which needs proof even at the same level", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const relay = "wss://relay.example.test";
      f.enable(relay);
      f.change(f.p, "watch");
      const save = (level: "off" | "watch" | "control", route: string | null, confirmed: boolean, choice?: string) => access.change(f.p, {
        ...access.options(f.p)[0]!, device: f.p.deviceId, level, relay: route, exceptions: choice ? { [f.project()]: choice } : {},
      }, wider => !wider || confirmed);
      expect(() => save("watch", relay, false)).toThrow();
      expect(() => access.read(f.p, relay, f.project())).toThrow();
      save("watch", relay, true);
      expect(access.read(f.p, relay, f.project())).toMatchObject({ level: "watch", inherited: false });
      // Turning it off reaches the exception without a password.
      save("watch", null, false);
      expect(() => access.read(f.p, relay, f.project())).toThrow();
      expect(access.read(f.p, null, f.project()).level).toBe("watch");
      // A new, lower exception keeps working away from home.
      save("control", relay, true, "inherit");
      save("control", relay, false, "watch");
      expect(access.read(f.p, relay, f.project())).toMatchObject({ level: "watch", inherited: false });
      // With the default off there is no switch, so an exception keeps its own route and a new one starts direct.
      save("off", null, false);
      expect(access.read(f.p, relay, f.project()).level).toBe("watch");
      save("off", null, false, "off");
      save("off", null, true, "watch");
      expect(() => access.read(f.p, relay, f.project())).toThrow();
    } finally { await f.stop(); }
  });

  test("turning off away from home reaches an exception whose folder is missing at that moment", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const relay = "wss://relay.example.test";
      f.enable(relay);
      const save = (level: "off" | "watch", route: string | null) => access.change(f.p, {
        ...access.options(f.p)[0]!, device: f.p.deviceId, level, relay: route }, () => true);
      save("off", null);
      save("watch", relay);
      f.change(f.p, "control", relay);
      const before = access.read(f.p, relay, f.project()).revision;
      renameSync(f.repo, f.repo + "-away");
      save("watch", null);
      renameSync(f.repo + "-away", f.repo);
      expect(() => access.read(f.p, relay, f.project())).toThrow();
      const back = access.read(f.p, null, f.project());
      expect(back).toMatchObject({ level: "control", relay: null });
      expect(back.revision).toBeGreaterThan(before);
      // Nor may a later, password-free change to Off bring the old route back.
      save("off", null);
      expect(() => access.read(f.p, relay, f.project())).toThrow();
    } finally { await f.stop(); }
  });

  test("lowering the default invalidates a list, held writer and stream immediately", async () => {
    const f = await fixture();
    try {
      const { access } = f.handlers;
      const save = (level: "control" | "watch") => access.change(f.p, {
        ...access.options(f.p).find(r => r.project === "all projects")!, device: f.p.deviceId, level, relay: null,
      }, wider => !wider || level === "control");
      save("control");
      const { id } = await f.host.start({ name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation }, f.repo, "shell");
      const stream = f.attach(id);
      await vi.waitFor(() => expect(stream.liveEdge).toBe(true));
      const signed = await f.sign({ action: "control", terminal: id, attachment: stream.attachment, epoch: 1 });
      expect(await f.call("commit", signed)).toMatchObject({ outcome: "controlled" });
      const list = await f.connection.call("terminal.list.v1", {}, () => true);
      expect(list.valid()).toBe(true);
      const all = access.options(f.p)[0]!;
      expect(await f.call("save", { edit: { device: f.p.deviceId, before: all.before, previousRelay: "",
        revision: all.revision, principal: all.principal, level: "watch", relay: "", exceptions: {} } })).toEqual({ saved: true });
      expect(list.valid()).toBe(false);
      expect(f.host.controlState(id)?.controller).toBeNull();
      expect(f.host.viewerCount(id)).toBe(0);
      expect(f.errors).toEqual(["not_found"]);
      expect(access.read(f.p, null, f.project()).level).toBe("watch");
    } finally { await f.stop(); }
  });

  test("ending a session stops the next batch of terminal input", async () => {
    const f = await fixture(), handlers = actions();
    try {
      const ch = await handlers.approvalChallenge(f.p, { verb: "unlock", coverage: 1 }) as { challenge: string };
      await handlers.passkeyUnlock(f.p, { coverage: 1, challenge: ch.challenge, assertion: assertionPayload(f.key, ch.challenge, handle()) });
      f.change(f.p, "control");
      const { id } = await f.host.start({ name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation }, f.repo, "shell");
      const stream = f.attach(id);
      await vi.waitFor(() => expect(stream.liveEdge).toBe(true));
      const signed = await f.sign({ action: "control", terminal: id, attachment: stream.attachment, epoch: 1 });
      expect(await f.call("commit", { ...signed, assertion: { useFreshSession: true } })).toMatchObject({ outcome: "controlled" });
      const send = (seq: number, kind: number, bytes: Buffer) => {
        const header = Buffer.alloc(25);
        header[0] = kind;
        Buffer.from(stream.attachment, "hex").copy(header, 1);
        header.writeBigUInt64BE(2n, 17);
        stream.input({ type: FrameType.TERM_IN, streamId: 3, seq, payload: Buffer.concat([header, bytes]) });
      };
      send(1, 2, Buffer.from([0, 92, 0, 24]));
      send(2, 1, Buffer.from("a"));
      await handlers.passkeyLock(f.p);
      send(3, 1, Buffer.from("b"));
      expect(f.input).toEqual(["a"]);
    } finally { await f.stop(); }
  });

  test("explicit off, project isolation, signed UV, duplicate receipt, resize then ordered input and replay refusal", async () => {
    const f = await fixture();
    try {
      const owner = { name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation };
      const { id } = await f.host.start(owner, f.repo, "shell");
      const other = await f.host.start(owner, f.other, "shell");
      expect(await f.call("list", {})).toMatchObject({ terminals: [{ control: false }, { control: false }] });
      f.handlers.access.change(f.p, { ...f.handlers.access.options(f.p)[0]!, device: f.p.deviceId,
        level: "off", relay: null }, wider => !wider);
      expect(await f.call("list", {})).toEqual({ projects: [], terminals: [], accessOff: true });
      expect(() => f.change(f.p, "control", null, false)).toThrow();
      f.change(f.p, "control");
      expect(() => f.attach(other.id)).toThrow("Terminal unavailable");
      expect(await f.call("list", {})).toMatchObject({ terminals: [{ terminal: id }] });
      const stream = f.attach(id);
      await vi.waitFor(() => expect(stream.liveEdge).toBe(true));
      expect(f.frames.map(frame => frame.payload[0]).slice(0, 3)).toEqual([TerminalTag.meta, TerminalTag.ready, TerminalTag.control]);
      const params = { action: "control", terminal: id, attachment: stream.attachment, epoch: 1 };
      const signed = await f.sign(params);
      await expect(f.call("commit", { ...signed, lease: true })).rejects.toThrow();
      await expect(f.call("commit", { ...signed, scopeDigest: "other" })).rejects.toThrow();
      await expect(f.call("commit", { ...signed, assertion: assertionPayload(f.key, signed.challenge, handle(), false) })).rejects.toMatchObject({ code: "passkey_failed" });
      expect(f.host.controlState(id)?.controller).toBeNull();
      const receipt = await f.call("commit", signed);
      expect(receipt).toMatchObject({ outcome: "controlled", epoch: 2 });
      const send = (seq: number, kind: number, bytes: Buffer) => {
        const header = Buffer.alloc(25);
        header[0] = kind;
        Buffer.from(stream.attachment, "hex").copy(header, 1);
        header.writeBigUInt64BE(2n, 17);
        stream.input({ type: FrameType.TERM_IN, streamId: 3, seq, payload: Buffer.concat([header, bytes]) });
      };
      send(1, 2, Buffer.from([0, 92, 0, 24]));
      send(2, 1, Buffer.from("one"));
      send(2, 1, Buffer.from("duplicate"));
      expect(f.input).toEqual(["one"]);
      expect(f.errors).toEqual(["input_stopped"]);
      expect(await f.call("commit", signed)).toEqual(receipt);
      expect(f.host.controlState(id)?.controller).toBeNull();
      expect(await f.call("operation", { operation: signed.operation })).toEqual(receipt);
    } finally { await f.stop(); }
  });

  test("replay is one cut with geometry, held output and a concurrent exit", async () => {
    const f = await fixture();
    try {
      const { id } = await f.host.start({ name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation }, f.repo, "shell");
      f.output("before");
      f.attach(id);
      f.host.resize(id, 87, 27);
      f.output("after");
      f.exits.pop()!();
      await vi.waitFor(() => expect(f.frames.at(-1)?.type).toBe(FrameType.END));
      expect(f.frames.map(x => x.seq)).toEqual(f.frames.map((_, i) => i));
      expect(f.frames.slice(0, -1).map(x => x.payload[0])).toEqual([1, 2, 3, 4, 6, 5, 9]);
      expect(f.frames[1]!.payload.subarray(1).toString()).toContain("before");
      expect(f.frames[5]!.payload.subarray(1).toString()).toBe("after");
      expect(JSON.parse(f.frames[3]!.payload.subarray(1).toString()).role).toBe("observer");
    } finally { await f.stop(); }
  });

  test("retained exit drops the PTY viewer and loses scrollback authority immediately on revocation", async () => {
    const f = await fixture();
    try {
      const { id } = await f.host.start({ name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation }, f.repo, "shell");
      expect(() => f.attach(id, undefined, 1)).toThrow();
      const stream = f.attach(id, undefined, 0);
      await vi.waitFor(() => expect(stream.liveEdge).toBe(true));
      await expect(f.sign({ action: "control", terminal: id, attachment: stream.attachment, epoch: 1 })).rejects.toThrow();
      await expect(f.sign({ action: "start-and-control", project: f.project() })).rejects.toThrow();
      expect(f.host.controlState(id)?.controller).toBeNull();
      f.exits.pop()!();
      expect(f.frames.at(-1)?.payload[0]).toBe(TerminalTag.exit);
      expect(f.host.viewerCount(id)).toBe(0);
      expect(f.errors).toEqual([]);
      f.change(f.p, "off");
      expect(f.errors).toEqual(["not_found"]);
    } finally { await f.stop(); }
  });

  test("a stalled phone overflows alone and loss of access during pacing delivers no queued bytes", async () => {
    const f = await fixture();
    try {
      const { id } = await f.host.start({ name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation }, f.repo, "shell");
      let seen = 0;
      const mac = { output: (b: Buffer) => { seen += b.length; }, control() {} };
      f.host.attach(id, mac);
      const stream = f.attach(id);
      await vi.waitFor(() => expect(stream.liveEdge).toBe(true));
      for (let i = 0; i < 32; i++) f.output("x".repeat(16384));
      expect(f.errors).toEqual(["overflow"]);
      expect(f.host.isController(id, mac)).toBe(true);
      expect(f.host.paused(id)).toBe(false);
      expect(seen).toBe(32 * 16384);
      f.connection.stream = undefined;
      f.pacing.allow = false;
      f.frames.length = 0;
      const held = f.attach(id);
      await vi.waitFor(() => expect(held.pending).toBe(true));
      f.change(f.p, "off", null, false);
      held.pump(3, () => true, frame => { f.frames.push(frame); return true; });
      expect(f.frames).toEqual([]);
      expect(f.errors.at(-1)).toBe("not_found");
      expect(f.host.viewerCount(id)).toBe(1);
    } finally { await f.stop(); }
  });

  test("a displaced writer and an undrained PTY cannot pass a stale claim", async () => {
    const f = await fixture();
    try {
      f.change(f.p, "control");
      const { id } = await f.host.start({ name: f.p.accountName, generation: store.accountOf(f.p.accountName)!.generation }, f.repo, "shell");
      const mac = { output() {}, control() {} };
      f.host.attach(id, mac);
      const stream = f.attach(id);
      await vi.waitFor(() => expect(stream.liveEdge).toBe(true));
      const request = () => f.sign({ action: "control", terminal: id, attachment: stream.attachment, epoch: f.host.writerState(id)!.epoch });
      const stale = await request();
      f.host.releaseControl(id, mac);
      f.host.takeControl(id, mac);
      await expect(f.call("commit", stale)).rejects.toMatchObject({ code: "control_changed" });
      const held = await request();
      f.hook.pending = 1;
      f.hook.drop = false;
      expect(await f.call("commit", held)).toMatchObject({ outcome: "failed" });
      expect(f.host.isController(id, mac)).toBe(true);
      expect(f.input).toEqual([]);
      stream.close();
    } finally { await f.stop(); }
  });

  test.each(["inherited Fast", "Fast LAN", "Fast approved relay", "Secure"] as const)(
    "%s pairing and a registered passkey cannot substitute for shell start authority", async scenario => {
      const f = await fixture();
      try {
        const route = scenario === "Fast approved relay" ? "wss://relay.example.test" : null;
        if (scenario === "inherited Fast") declareNewInstallSolo(store, f.p.accountName, clock());
        else setOwnerMode(store, scenario === "Secure" ? "secure" : "fast", f.p.accountName, clock());
        expect(ownerModeSetting(store, clock())).toMatchObject({
          mode: scenario === "Secure" ? "secure" : "fast", explicit: scenario !== "inherited Fast",
        });
        f.enable(route);
        f.change(f.p, "control", route);
        const connection = new TerminalConnection(f.handlers, f.p, route, () => clockAt, () => true);
        expect((await connection.call("terminal.list.v1", {}, () => true)).result)
          .toMatchObject({ projects: [{ control: true, start: false }, { control: false, start: false }] });
        for (const extra of [{}, { task: "t", run: 1 }]) {
          await expect(connection.call("terminal.challenge.v1", {
            action: "start-and-control", project: f.project(), ...extra,
          }, () => true)).rejects.toMatchObject({ code: "local_confirmation" });
        }
        expect(f.host.list(f.p.accountName)).toEqual([]);
        expect(f.exits).toHaveLength(0);
      } finally { await f.stop(); }
    });

  // Exercise the separate signed reservation protocol with a synthetic start
  // authority. No paired transport currently supplies one.
  function allowFixtureStart(f: Awaited<ReturnType<typeof fixture>>) {
    const read = f.handlers.access.read;
    vi.spyOn(f.handlers.access, "read").mockImplementation((...args) => ({ ...read(...args), mayStart: true }));
  }

  test("a preparation failure has a final receipt and replay never retries spawn", async () => {
    const f = await fixture();
    try {
      allowFixtureStart(f);
      f.change(f.p, "control");
      const signed = await f.sign({ action: "start-and-control", project: f.project() });
      let preparations = 0;
      f.hook.prepared = () => { preparations++; throw Error("preparation failed"); };
      const result = await f.call("commit", signed);
      expect(result).toMatchObject({ outcome: "failed" });
      expect(await f.call("operation", { operation: signed.operation })).toEqual(result);
      expect(await f.call("commit", signed)).toEqual(result);
      expect(preparations).toBe(1);
      expect(f.exits).toHaveLength(0);
    } finally { await f.stop(); }
  });

  const moveOn = (repo: string) => execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "later"]);
  /** Do `change` once, after git was asked and just before the save it was asked for. */
  function justBeforeTheSave(change: () => void): () => boolean {
    const db = store.handle, exec = db.exec.bind(db);
    let done = false;
    const spy = vi.spyOn(db, "exec").mockImplementation(sql => {
      if (!done && sql.startsWith("BEGIN IMMEDIATE")) { done = true; spy.mockRestore(); change(); }
      exec(sql);
    });
    return () => done;
  }

  test.each([
    ["the phone's access is turned off", (f: Awaited<ReturnType<typeof fixture>>) => { f.change(f.p, "off", null, false); }, "refused"],
    ["the phone is removed", (f: Awaited<ReturnType<typeof fixture>>) => { expect(revokePairedDeviceRecord(store.handle, f.p.deviceId, clock())).toBe(true); }, "refused"],
    ["the project moves to another commit", (f: Awaited<ReturnType<typeof fixture>>) => { moveOn(f.repo); }, "failed"],
  ] as const)("%s after git was asked and before the approval is saved: nothing starts", async (_name, change, end) => {
    const f = await fixture();
    try {
      allowFixtureStart(f);
      f.change(f.p, "control");
      const signed = await f.sign({ action: "start-and-control", project: f.project() });
      const changed = justBeforeTheSave(() => change(f));
      if (end === "refused") await expect(f.call("commit", signed)).rejects.toThrow();
      else expect(await f.call("commit", signed)).toMatchObject({ outcome: "failed" });
      expect(changed()).toBe(true);
      expect(store.handle.prepare("SELECT outcome FROM terminal_operation WHERE operation=?").get(signed.operation)).toEqual(end === "refused" ? undefined : { outcome: "failed" });
      expect(f.exits).toHaveLength(0);
      expect(f.host.list(f.p.accountName)).toEqual([]);
    } finally { await f.stop(); }
  });

  test.each([
    ["the project moved to another commit", (repo: string) => { moveOn(repo); }],
    ["git can't read the project", (repo: string) => { renameSync(join(repo, ".git"), join(repo, "git-away")); }],
  ] as const)("%s after the phone asked: the approval is refused and nothing is saved", async (_name, change) => {
    const f = await fixture();
    try {
      allowFixtureStart(f);
      f.change(f.p, "control");
      const signed = await f.sign({ action: "start-and-control", project: f.project() });
      change(f.repo);
      await expect(f.call("commit", signed)).rejects.toMatchObject({ code: "commit_changed" });
      expect(store.handle.prepare("SELECT 1 FROM terminal_operation WHERE operation=?").get(signed.operation)).toBeUndefined();
      expect(f.exits).toHaveLength(0);
    } finally {
      if (existsSync(join(f.repo, "git-away"))) renameSync(join(f.repo, "git-away"), join(f.repo, ".git"));
      await f.stop();
    }
  });

  test.each(["none", "prepared", "spawned"] as const)("start consumes once, redemption is exclusive, revocation at %s", async revoke => {
    const f = await fixture();
    try {
      allowFixtureStart(f);
      f.change(f.p, "control");
      const signed = await f.sign({ action: "start-and-control", project: f.project() });
      if (revoke !== "none") {
        let spawns = 0;
        f.hook[revoke] = () => {
          f.change(f.p, "off", null, false);
          spawns = f.exits.length;
          if (revoke === "spawned") queueMicrotask(() => f.exits.pop()!());
        };
        await expect(f.call("commit", signed)).rejects.toThrow();
        expect(spawns).toBe(revoke === "spawned" ? 1 : 0);
        expect(store.handle.prepare("SELECT outcome FROM terminal_operation WHERE operation=?").get(signed.operation))
          .toMatchObject({ outcome: revoke === "prepared" ? "failed" : "unknown" });
        expect(f.host.list(f.p.accountName)).toEqual([]);
        expect(f.frames).toEqual([]);
        expect(f.input).toEqual([]);
        return;
      }
      const result = await f.call("commit", signed) as { terminal: string };
      expect(result).toMatchObject({ outcome: "started" });
      expect(await f.call("commit", signed)).toEqual(result);
      expect(f.exits).toHaveLength(1);
      const reconnect = new TerminalConnection(f.handlers, f.p, null, () => clockAt, () => true);
      expect((await reconnect.call("terminal.operation.v1", { operation: signed.operation }, () => true)).result).toEqual(result);
      expect((await reconnect.call("terminal.commit.v1", signed, () => true)).result).toEqual(result);
      expect(f.exits).toHaveLength(1);
      const first = f.attach(result.terminal, signed.operation);
      await vi.waitFor(() => expect(f.host.controlState(result.terminal)?.controller).toBe(f.p.accountName));
      clockAt += 60_000;
      first.check();
      expect(f.host.controlState(result.terminal)?.controller).toBeNull();
      first.close();
      f.connection.stream = undefined;
      const later = f.attach(result.terminal, signed.operation);
      await vi.waitFor(() => expect(later.liveEdge).toBe(true));
      expect(f.host.controlState(result.terminal)?.controller).toBeNull();
      later.close();
    } finally { await f.stop(); }
  });
});
