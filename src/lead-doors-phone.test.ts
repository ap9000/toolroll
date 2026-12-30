/** ADR 0006 (F1, F9): what a paired iPhone may ever confirm — a positive allowlist, checked apart from the Slice 1 gate. */
import { describe, expect, test } from "vitest";
import { doorPerson, phoneConfirmable, phoneDoorRefusal, PHONE_TASK_ACTIONS, type DoorOptions } from "./lead-doors.js";
import { APPROVAL_ACTIONS, CHALLENGE_ACTIONS, CHAT_ACTIONS, PHONE_NOT_CONFIRMABLE, PHONE_SHARED_ACTIONS, phoneSharedActionAllowed, type ChatAction } from "./chat-actions.js";
import { CHAT_TASK_ACTIONS } from "./chat-task-actions.js";

const action = (operation: string) => ({ operation, repo: "/r", request: {}, state: {}, terms: [], title: "t", stamp: "s".repeat(64) });

describe("the iPhone app's cards", () => {
  test("a phone is never a person: the door's person inference excludes it, whatever its call says", () => {
    expect(doorPerson({ via: "phone" })).toBe(false);
    expect(doorPerson({ via: "phone", person: true })).toBe(false);
    expect(doorPerson({ via: "telegram" })).toBe(true);
    expect(doorPerson({ via: "web" })).toBe(false);
    expect(doorPerson({ via: "web", person: true })).toBe(true);
    expect(doorPerson({ via: "cli", person: true })).toBe(false);
  });

  test("only reversible, non-approval kinds and operations are on the allowlist", () => {
    for (const kind of ["task", "next", "reserve", "hold", "steer"] as const) expect(phoneConfirmable(kind, { task: "a" }), kind).toBe(true);
    for (const kind of ["unhold", "scope", "agents", "review", "repair", "cancel", "control"] as const) expect(phoneConfirmable(kind, { task: "a" }), kind).toBe(false);
    expect(phoneConfirmable("answer", { reversible: true })).toBe(true);
    expect(phoneConfirmable("answer", { reversible: false })).toBe(false);
    expect(phoneConfirmable("task_action", { operation: "resume" })).toBe(false);
    for (const op of Object.keys(CHAT_TASK_ACTIONS)) expect(phoneConfirmable("task_action", { operation: op }), op).toBe(op !== "resume");
    expect([...PHONE_TASK_ACTIONS].sort()).toEqual(Object.keys(CHAT_TASK_ACTIONS).filter(op => op !== "resume").sort());
    for (const op of ["task_resume", "scope_approve", "result_accept", "task_start", "tool_add", "flow_browser", "task_cancel", "revision_accept", "sweep_file"])
      expect(phoneConfirmable("action", action(op)), op).toBe(false);
    expect(phoneConfirmable("action", action("task_archive"))).toBe(true);
  });

  test("every shared action on the phone's list lowers authority: not protected, no password, no approval, challenge or credential", () => {
    for (const op of PHONE_SHARED_ACTIONS) {
      const config = CHAT_ACTIONS[op as ChatAction];
      expect(config.protected, op).toBe(false);
      expect(config.password, op).toBe(false);
      expect(APPROVAL_ACTIONS.has(op), op).toBe(false);
      expect(CHALLENGE_ACTIONS.has(op), op).toBe(false);
      expect(phoneSharedActionAllowed(action(op) as never), op).toBe(true);
    }
    for (const op of APPROVAL_ACTIONS) expect(phoneSharedActionAllowed(action(op) as never), op).toBe(false);
    for (const op of CHALLENGE_ACTIONS) expect(phoneSharedActionAllowed(action(op) as never), op).toBe(false);
  });

  test("a phone's call carrying a person's flags is refused outright, while allowlisted reversible cards are now live (Slice 3)", () => {
    const refusal = (kind: Parameters<typeof phoneDoorRefusal>[0], payload: Record<string, unknown>, options: Pick<DoorOptions, "person" | "typedStart" | "confirm"> = {}) => phoneDoorRefusal(kind, payload, options);
    expect(refusal("task_action", { operation: "stop" })).toBeNull();
    expect(refusal("task_action", { operation: "stop" }, { person: true })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("task_action", { operation: "stop" }, { person: false })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("task_action", { operation: "stop" }, { confirm: true })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("action", action("task_start"), { typedStart: { provider: "telegram", event: "e" } })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("answer", { reversible: true }, { confirm: true })).toBeNull();
    expect(refusal("answer", { reversible: false }, { confirm: true })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("task_action", { operation: "resume" })).toBe(PHONE_NOT_CONFIRMABLE);
    expect(refusal("unhold", { task: "a" })).toBe(PHONE_NOT_CONFIRMABLE);
  });
});
// ---- Slice 3: live cards from the iPhone app, against a real store (F1 and F4, written before the doors open) --------

import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import { acquire, finalize } from "./claim.js";
import { Crew } from "./crew/board.js";
import { prepareSharedAction } from "./chat-actions.js";
import { chatTaskStamp } from "./chat-task-actions.js";
import { confirmLeadProposal, type ProposalKind } from "./lead-doors.js";
import { currentLocalOwner } from "./local-owner.js";
import { declareNewInstallSolo } from "./install-mode.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { requestTaskStop } from "./task-control.js";
import { activatePendingDevice, revokePairedDeviceRecord, savePendingDevice } from "./companion/store.js";
import { enrollAndUnlock, simulatedPasskey } from "../test/webauthn-test-support.js";
import { createCompanionActions } from "./companion/actions.js";
import type { CompanionReadRuntime } from "./companion/reads.js";
import { derivePasskeyUserHandle } from "./companion/webauthn.js";

describe("the iPhone app's live cards (Slice 3)", () => {
  const now = new Date("2026-11-29T09:00:00Z");
  const DEVICE = "dev_0f1e2d3c4b5a6978";
  let root: string, repo: string, store: Store, who: VerifiedApprover, token: string, thread: number, session: number;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "phone-cards-")));
    repo = join(root, "shop");
    mkdirSync(repo);
    store = openStore(join(root, "orders.db"));
    const account = addApprover(store, "operator", now);
    if (!account.ok) throw Error("account");
    token = account.token;
    for (const phase of ["plan", "build", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "fixture", now);
    const verified = verifyApproverStanding(store, "operator", store.accountOf("operator")!.generation, [repo]);
    if (!verified.ok) throw Error("identity");
    who = verified.who;
    session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "cards", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, now);
    thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
    if (!fileTaskProposal(store, { id: "t-1", title: "Tidy the footer", repo, filedVia: "cli" }, now).ok) throw Error("task");
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, { deviceId: DEVICE, accountName: "operator", deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8),
      devicePsk: Buffer.alloc(32, 9), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("operator")!.generation, createdAt: now.toISOString() });
    expect(activatePendingDevice(store, DEVICE, now)).toBe("activated");
  });
  afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  /** A pending card of any kind, from an answered turn in the operator's own thread. */
  function card(kind: ProposalKind, payload: Record<string, unknown>): number {
    const turn = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "cards", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, now);
    if (!turn.ok) throw Error(turn.reason);
    const started = store.startLeadTurn(turn.id, now);
    if (!started.ok) throw Error("start");
    const id = store.draftLeadProposal({ thread, turn: turn.id, kind, payload, ceilingDigest: who.ceilingDigest }, now)!;
    store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Here it is.", activity: "" } }, now);
    return id;
  }
  const action = (operation: Parameters<typeof prepareSharedAction>[2], input: Record<string, unknown>) =>
    card("action", { ...prepareSharedAction(store, who, operation, input, root, now) });
  const phone = (id: number, flags: Record<string, unknown> = {}, device: { deviceId: string } | null = { deviceId: DEVICE }) =>
    confirmLeadProposal(store, who, id, now, { authority: "full", via: "phone", evidenceRoot: root, ...(device === null ? {} : { deviceId: device.deviceId }), ...flags });
  const ledgerCount = () => Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger").get()?.["n"]);

  /** An attempt that is building now (the stop card's own run). */
  function building(id = "t-1"): number {
    if (store.getScope(id) === null) propose(store, { taskId: id, goal: "Tidy the footer.", now });
    expect(approve(store, id, who.name, now, store.getScope(id)!.digest, token).ok).toBe(true);
    register(store, { name: "worker", host: "test", capacity: 1, repos: [repo], now, newToken: () => "worker-token" });
    const ref = store.lookupRef(id)!, claim = acquire(store, ref.id, "worker", { token: "worker-token", now, newLeaseId: () => "lease-1" });
    if (!claim.ok) throw Error(claim.reason);
    const route = store.routeAuthorityFor(ref.id, "builder");
    if (!route?.ok) throw Error("route");
    return store.startRun({ taskRef: ref.id, leaseId: claim.claim.leaseId, runner: "worker", branch: "fixture", worktree: repo, route: route.stamp, now });
  }
  /** An attempt stopped and settled (the resume card's own run). */
  function stopped(id = "t-1"): number {
    const run = building(id);
    expect(requestTaskStop(store, { taskId: id, runId: run, by: who.name, via: "web" }, now).ok).toBe(true);
    finalize(store, "lease-1", { kind: "interrupted", runId: run, taskId: id, stopRun: run, now });
    return run;
  }

  test("Stop from the iPhone app (team install): the stop is recorded as the phone's, by the person", () => {
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(phone(id)).toMatchObject({ ok: true, kind: "task_action", said: expect.stringContaining("Stop requested") });
    expect(store.stopOf(run)).toMatchObject({ requestedVia: "phone", requestedBy: expect.stringContaining("operator") });
    expect(store.getLeadProposal(id)).toMatchObject({ state: "confirmed", outcome: expect.objectContaining({ via: "phone" }) });
  });

  test("a reversible answer from the iPhone app is recorded as the phone's", () => {
    const run = building();
    store.saveDecision({ run, urgency: "blocking", recap: "r", question: "Which?", options: [{ id: "x", label: "X", consequence: "cx", reversible: true }], recommendation: "x" }, now);
    const decision = store.listDecisions("open")[0]!.id;
    const id = card("answer", { decision, task: "t-1", option: "x", optionLabel: "X", reversible: true, rationale: "x" });
    expect(phone(id)).toMatchObject({ ok: true, kind: "answer" });
    expect(store.getDecision(decision)).toMatchObject({ answeredBy: "operator", answeredVia: "phone" });
  });

  test("the phone turns on chat for the approved job without touching its running build", () => {
    const run = building();
    expect(fileTaskProposal(store,{id:"t-2",title:"Check the footer",repo,filedVia:"cli"},now).ok).toBe(true);
    const crew = new Crew(store);
    const board = crew.register({thread,owner:who.name,repo,card:44,tasks:["t-1","t-2"],title:"Footer"},now);
    const id = action("crew_enable",{board,reason:"Both agents edit the footer.",signals:["shared-files"]});
    expect(crew.boardOf({card:44})).toBeNull();
    expect(phone(id)).toMatchObject({ok:true});
    expect(crew.boardOf({card:44})).toBe(board);
    expect(store.getRun(run)?.finishedAt).toBeNull();
    expect(store.getScope("t-2")?.approvedAt ?? null).toBeNull();
  });

  test("an allowlisted shared action runs from the iPhone app", () => {
    const id = action("task_archive", { task: "t-1" });
    expect(phone(id)).toMatchObject({ ok: true });
    expect(store.getLeadProposal(id)?.state).toBe("confirmed");
  });

  // F1: resume (both shapes) with a person's flags forged; unhold; never without a device.
  test.each([
    ["no flags", {}], ["person", { person: true }], ["confirm", { confirm: true }], ["typedStart", { typedStart: { provider: "telegram", event: "e-1" } }],
  ] as const)("resume from the iPhone app with %s is refused: the stop holds and no row is written", (_label, flags) => {
    const run = stopped();
    const resumeCard = card("task_action", { task: "t-1", taskTitle: "Tidy the footer", operation: "resume", run, stamp: chatTaskStamp(store, who, "t-1") });
    const resumeAction = action("task_resume", { task: "t-1", run });
    const before = ledgerCount();
    for (const id of [resumeCard, resumeAction]) {
      expect(phone(id, flags)).toMatchObject({ ok: false, reason: "not-confirmable" });
      expect(store.getLeadProposal(id)?.state).toBe("pending");
    }
    expect(store.stopOf(run)?.resumedAt ?? null).toBeNull();
    expect(ledgerCount()).toBe(before);
  });

  test.each([["person", { person: true }], ["confirm", { confirm: true }], ["typedStart", { typedStart: { provider: "telegram", event: "e-1" } }]] as const)(
    "an allowlisted card carrying %s from the iPhone app is refused outright", (_label, flags) => {
      const run = building();
      const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
      expect(phone(id, flags)).toMatchObject({ ok: false, reason: "not-confirmable" });
      expect(store.stopOf(run)).toBeNull();
      expect(store.getLeadProposal(id)?.state).toBe("pending");
    });

  test("unhold from the iPhone app is refused; the hold stands", () => {
    const ref = store.lookupRef("t-1")!;
    store.hold(ref.id, "waiting on design", null, now);
    const holdId = store.activeHolds(ref.id, now).find(one => one.ownerKind === "operator")!.id;
    const id = card("unhold", { task: "t-1", holdId });
    expect(phone(id)).toMatchObject({ ok: false, reason: "not-confirmable" });
    expect(store.activeHolds(ref.id, now).some(one => one.id === holdId)).toBe(true);
  });

  test("a phone call naming no device is refused, before anything is written", () => {
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(phone(id, {}, null)).toMatchObject({ ok: false, reason: "standing" });
    expect(store.stopOf(run)).toBeNull();
    expect(store.getLeadProposal(id)?.state).toBe("pending");
  });

  test("a removed iPhone's tap is refused, on a team install too", () => {
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    revokePairedDeviceRecord(store.handle, DEVICE, now);
    expect(phone(id)).toMatchObject({ ok: false });
    expect(store.stopOf(run)).toBeNull();
  });

  // F4: solo installs, through the whole confirmation path (the shared door and applyChatTaskAction's own gate).
  test("solo install, the owner's live iPhone: Stop goes through the shared door and the task action's own seat check", () => {
    declareNewInstallSolo(store, "operator", now);
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(phone(id)).toMatchObject({ ok: true, said: expect.stringContaining("Stop requested") });
    expect(store.stopOf(run)?.requestedVia).toBe("phone");
  });

  test("solo install, a removed iPhone: refused, nothing written", () => {
    declareNewInstallSolo(store, "operator", now);
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    const archive = action("task_archive", { task: "t-1" });
    revokePairedDeviceRecord(store.handle, DEVICE, now);
    expect(phone(id)).toMatchObject({ ok: false, reason: "standing" });
    expect(phone(archive)).toMatchObject({ ok: false });
    expect(store.stopOf(run)).toBeNull();
    expect(store.getLeadProposal(archive)?.state).not.toBe("confirmed");
  });

  test("solo install, another account's iPhone: refused", () => {
    declareNewInstallSolo(store, "operator", now);
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(phone(id, {}, { deviceId: "dev_ffffffffffffffff" })).toMatchObject({ ok: false, reason: "standing" });
    expect(store.stopOf(run)).toBeNull();
  });

  test("the sole account confirming from its iPhone never acts as this computer's local owner", () => {
    declareNewInstallSolo(store, "operator", now);
    expect(currentLocalOwner()).toBeNull();
    const id = action("task_archive", { task: "t-1" });
    expect(phone(id)).toMatchObject({ ok: true });
    expect(store.getLeadProposal(id)?.outcome).toMatchObject({ via: "phone" });
  });

  test("the team install's chat roads are unchanged: a Slack tap still needs its own paired binding on solo", () => {
    declareNewInstallSolo(store, "operator", now);
    const run = building();
    const id = card("task_action", { task: "t-1", operation: "stop", run, stamp: chatTaskStamp(store, who, "t-1") });
    expect(confirmLeadProposal(store, who, id, now, { authority: "full", via: "slack", evidenceRoot: root })).toMatchObject({ ok: false, reason: "standing" });
    expect(store.stopOf(run)).toBeNull();
  });

  // Codex Wave 2 #1: steering modes are allowlisted, and a phone's Resume (steer mode "resume") stands only while its
  // approvals are unlocked, checked before the card is used up.
  test("steer cards: only the known modes are on the phone's list", () => {
    for (const mode of [undefined, "pause", "pause-and-steer", "resume"]) expect(phoneConfirmable("steer", { task: "t-1", ...(mode === undefined ? {} : { mode }) }), String(mode)).toBe(true);
    for (const mode of ["continue", "kill", ""]) expect(phoneConfirmable("steer", { task: "t-1", mode }), mode).toBe(false);
  });

  test("a steer Resume card from the iPhone without unlocked approvals is refused, and the card stays pending", () => {
    const run = building();
    const id = card("steer", { task: "t-1", taskTitle: "Tidy the footer", mode: "resume", sawRun: run, request: "req-00000001" });
    const forged = phone(id, { confirm: true });
    expect(forged).toMatchObject({ ok: false });
    expect(phone(id)).toMatchObject({ ok: false, reason: "needs-unlock" });
    expect(store.getLeadProposal(id)?.state).toBe("pending");
  });

  test("a steer Resume card from the iPhone with unlocked approvals reaches the resume itself (not refused for authority)", async () => {
    const run = building();
    const runtime = { store, clock: () => now, evidenceRoot: root, visible: (r: string | null) => r !== null, familyOf: (id: string) => store.taskFamilyOf(id, null, true),
      runVisible: () => true, taskRepoOf: () => repo, workAccess: () => ({ ok: true }) as never, options: {} as never, liveCeiling: () => ({ repos: new Set([repo]), roots: new Set([repo]) }) } as unknown as CompanionReadRuntime;
    const actions = createCompanionActions({ runtime, workspaceLabel: () => "Shop" });
    const identity = store.workspaceIdentity();
    await enrollAndUnlock(actions, { kind: "paired-device", deviceId: DEVICE, accountName: "operator", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration,
      requestFromThisComputer: false } as never, simulatedPasskey(), derivePasskeyUserHandle(identity.id, "operator"));
    const id = card("steer", { task: "t-1", taskTitle: "Tidy the footer", mode: "resume", sawRun: run, request: "req-00000002" });
    const outcome = phone(id);
    // The build isn't paused, so the resume itself says so: the phone's authority was not what refused it.
    expect(outcome).toMatchObject({ ok: false, reason: "stale" });
    expect(outcome.ok === false ? outcome.reason : "").not.toBe("needs-unlock");
  });

  // Codex final #1: no phone road renews a person's fast-start window — the Retry card as much as task.requeue.
  test("a Retry card from the iPhone (no unlocked approvals needed) leaves an expired fast-start deadline expired", () => {
    const run = building();
    store.finishRun(run, { outcome: "failed", reason: "test timeout", now });
    store.handle.prepare("UPDATE task SET state = 'failed' WHERE id = 't-1'").run();
    store.handle.prepare("UPDATE claim SET released_at = ? WHERE lease_id = 'lease-1'").run(now.toISOString());
    const ref = store.lookupRef("t-1")!;
    const expired = new Date(now.getTime() - 60_000).toISOString();
    store.handle.prepare("UPDATE task_ref SET fast_start_until = ? WHERE id = ?").run(expired, ref.id);
    const id = card("task_action", { task: "t-1", operation: "retry", stamp: chatTaskStamp(store, who, "t-1") });
    expect(phone(id)).toMatchObject({ ok: true, said: "Task queued again." });
    expect(store.handle.prepare("SELECT fast_start_until FROM task_ref WHERE id = ?").get(ref.id)?.["fast_start_until"]).toBe(expired);
  });
});
