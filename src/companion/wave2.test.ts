/**
 * Wave 2 Companion Actions & ADR 0006 Slice 3 tests:
 *  - decision.answer (reversible + irreversible confirm gate + secret scan + idempotent replay)
 *  - task.unhold (exact hold id + stale refusal)
 *  - task.requeue (retry pins + optional steering note + stale refusal)
 *  - task.steer (live run guidance + secret scan)
 *  - task.stop (run_stop with requested_via = 'phone' + replay)
 *  - chat.card.confirm / chat.card.dismiss (solo seat check + allowlist + dismiss)
 */
import { crewSweep } from "../../test/crew.js";
import { Crew } from "../crew/board.js";
import { CrewPostInputSchema } from "../contracts/crew.js";
import { crewTools } from "../crew/tools.js";
import { tickLiveSteer } from "../steer-live.js";
import { openSteerMailbox, closeSteerMailbox } from "../steer-mailbox.js";
import { crewBrief, pending } from "../crew/delivery.js";
import { unlockPhone } from "../../test/webauthn-test-support.js";
import { clearPasskeyLeases } from "./passkey-gate.js";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { subscriptionCredentialKey } from "../converse.js";
import { PersonalQueue } from "../lead-queue.js";
import { plannerSourceOf } from "../planner-source.js";
import { addApprover, approve, propose } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { createCompanionChat } from "./chat.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, pruneDeviceIdempotency, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { CompanionWorkError, createCompanionWork } from "./work.js";

const T0 = new Date("2026-11-29T10:00:00.000Z");
const KEY = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

let dir: string, store: Store, evidenceRoot: string, repo: string, token: string;
let clockAt = T0.getTime();
const clock = () => new Date(clockAt);

function workHarness(onMutated?: () => void) {
  return createCompanionWork({
    runtime: {
      store, clock, evidenceRoot,
      managedRepos: () => [repo],
      visible: one => one === repo,
      familyOf: task => store.taskFamilyOf(task, [repo], false),
      runVisible: () => true,
    },
    nowMs: () => clockAt,
    ...(onMutated ? { onMutated } : {}),
  });
}

function pairPhone(deviceId: string, account: string): PairedDevicePrincipal {
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, {
    deviceId, accountName: account, deviceName: "Alex's iPhone",
    phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3),
    recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf(account)!.generation,
    createdAt: clock().toISOString(),
  });
  expect(activatePendingDevice(store, deviceId, clock())).toBe("activated");
  return {
    kind: "paired-device", deviceId, accountName: account,
    workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false,
  };
}

function makeUnstartedTask(taskId: string): number {
  store.createTask({ id: taskId, title: "Wave 2 test task" }, clock());
  const ref = store.lookupRef(taskId)!.id;
  store.placeTask(ref, repo, {}, clock());
  propose(store, {
    taskId, goal: "Do the work", touches: ["src/"],
    acceptance: [{ id: "c1", statement: "Tests pass", how: null, evidence: ["manual-review"] }],
    now: clock(),
  });
  return ref;
}

function makeTaskAndRun(taskId: string): { refId: number; runId: number; digest: string } {
  const ref = makeUnstartedTask(taskId);
  const scope = store.getScope(taskId)!;
  const app = approve(store, taskId, "alex", clock(), scope.digest, token);
  if (!app.ok) throw new Error(app.reason);
  const route = store.routeAuthorityFor(ref, "builder");
  if (!route?.ok) throw new Error("route");
  const leaseId = `lease-${taskId}`;
  store.handle.prepare("INSERT INTO claim (task_ref, runner, lease_id, lease_generation, acquired_at, heartbeat_at, expires_at) VALUES (?, 'local', ?, 1, ?, ?, ?)")
    .run(ref, leaseId, clock().toISOString(), clock().toISOString(), new Date(clock().getTime() + 60_000).toISOString());
  const runId = store.startRun({ taskRef: ref, leaseId, runner: "local", branch: `so/${taskId}`, worktree: `/pool/${taskId}`, route: route.stamp, now: clock() });
  store.stampRun(runId, { scopeDigest: scope.digest });
  return { refId: ref, runId, digest: scope.digest };
}

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try { await fn(); return "ok"; }
  catch (err) {
    return err instanceof CompanionWorkError || (err as { code?: unknown }).code !== undefined
      ? String((err as { code: unknown }).code) : `threw:${String(err)}`;
  }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "so-phone-wave2-"));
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

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Wave 2 companion actions (v192)", () => {
  test.each([null, "drafted", "requested"] as const)("task.replan requests a plan with the person's note, retaining the task (%s)", async plan => {
    let mutations = 0;
    const work = workHarness(() => { mutations++; });
    const phone = await unlockPhone(store, clock, pairPhone("dev-replan", "alex"));
    const task = "t-replan", refId = makeUnstartedTask(task);
    store.setPlanState(refId, plan);
    const scope = store.getScope(task);
    const before = plannerSourceOf(store, evidenceRoot, task, []);
    expect(before.ok).toBe(true);
    const params = { task, note: "Keep the existing API and explain the migration.", idempotencyKey: KEY(90) };
    const result = await work.call(phone, "task.replan", params);
    expect(result).toMatchObject({ task, planning: true, replayed: false });
    expect(store.lookupRef(task)).toMatchObject({ id: refId, plan: "requested", planningGeneration: plan === null ? 0 : 1 });
    expect(store.getScope(task)).toEqual(scope);
    expect(store.listSteerNotes(refId)).toMatchObject([{ author: "alex", note: params.note, authorshipState: "verified" }]);
    const source = plannerSourceOf(store, evidenceRoot, task, []);
    expect(source.ok).toBe(true);
    if (before.ok && source.ok) {
      expect(source.source.contract.feedback).toMatchObject([{ author: "alex", note: params.note }]);
      expect(source.source.sourceDigest).not.toBe(before.source.sourceDigest);
    }
    // The receipt lasts for the pairing, even after the task moved on and the ordinary receipt sweep ran.
    store.setTaskState(task, "done", clock());
    pruneDeviceIdempotency(store.handle, new Date(clockAt + 2 * 24 * 60 * 60_000));
    expect(await work.call(phone, "task.replan", params)).toEqual({ ...(result as object), replayed: true });
    expect(await codeOf(() => work.call(phone, "task.replan", { ...params, note: "Different feedback" }))).toBe("idempotency_key_conflict");
    expect(store.listSteerNotes(refId)).toHaveLength(1);
    expect(mutations).toBe(1);
  });

  test("task.decline cancels an unapproved task and records the person's reason once", async () => {
    const work = workHarness();
    const phone = await unlockPhone(store, clock, pairPhone("dev-decline", "alex"));
    const task = "t-decline", refId = makeUnstartedTask(task);
    const params = { task, note: "We no longer need this change.", idempotencyKey: KEY(91) };
    expect(await work.call(phone, "task.decline", params)).toMatchObject({ task, declined: true, replayed: false });
    expect(store.getTask(task)?.state).toBe("cancelled");
    const ledger = () => store.handle.prepare("SELECT actor, detail FROM action_ledger WHERE task_id = ? AND action = 'declined from iPhone'").all(task);
    expect(ledger()).toEqual([{ actor: "alex", detail: JSON.stringify({ device: phone.deviceId, note: params.note }) }]);
    pruneDeviceIdempotency(store.handle, new Date(clockAt + 2 * 24 * 60 * 60_000));
    expect(await work.call(phone, "task.decline", params)).toMatchObject({ task, declined: true, replayed: true });
    expect(await codeOf(() => work.call(phone, "task.decline", { ...params, note: "Other reason" }))).toBe("idempotency_key_conflict");
    expect(ledger()).toHaveLength(1);
    expect(store.listSteerNotes(refId)).toEqual([]);
  });

  test.each(["running", "running-without-claim", "claimed", "approved", "done", "cancelled", "previous-build"])("decision-card RPCs refuse %s tasks without changing them", async state => {
    const work = workHarness();
    const phone = await unlockPhone(store, clock, pairPhone("dev-refused", "alex"));
    const task = "t-refused";
    let refId: number;
    if (state === "running" || state === "running-without-claim" || state === "claimed" || state === "previous-build") {
      const run = makeTaskAndRun(task);
      refId = run.refId;
      if (state === "running" || state === "running-without-claim") store.handle.prepare("UPDATE task SET state = 'running' WHERE id = ?").run(task);
      if (state === "running-without-claim") store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(clock().toISOString(), refId);
      if (state === "claimed") store.handle.prepare("UPDATE task SET state = 'queued' WHERE id = ?").run(task);
      if (state === "previous-build") {
        store.finishRun(run.runId, { outcome: "failed", reason: "failed", now: clock() });
        store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(clock().toISOString(), refId);
        store.handle.prepare("UPDATE task SET state = 'queued' WHERE id = ?").run(task);
        store.handle.prepare("UPDATE task_scope SET approved_at = NULL, approved_digest = NULL WHERE task_id = ?").run(task);
      }
    } else {
      refId = makeUnstartedTask(task);
      if (state === "approved") expect(approve(store, task, "alex", clock(), store.getScope(task)!.digest, token).ok).toBe(true);
      else store.setTaskState(task, state as "done" | "cancelled", clock());
    }
    const before = { task: store.getTask(task), ref: store.lookupRef(task), scope: store.getScope(task), runs: store.runsFor(refId) };
    for (const method of ["task.replan", "task.decline"]) {
      await expect(work.call(phone, method, { task, note: "Please change it.", idempotencyKey: KEY(92) })).rejects.toMatchObject({ code: "refused", message: expect.stringMatching(/running|approved|ended|started/) });
    }
    expect({ task: store.getTask(task), ref: store.lookupRef(task), scope: store.getScope(task), runs: store.runsFor(refId) }).toEqual(before);
    expect(store.listSteerNotes(refId)).toEqual([]);
    expect(store.handle.prepare("SELECT count(*) AS n FROM device_idempotency").get()?.["n"]).toBe(0);
  });

  test.each(["task.steer", "task.replan", "task.decline"])("%s requires the same paired person and visible project", async method => {
    const work = workHarness();
    const phone = pairPhone("dev-auth", "alex");
    const refId = makeUnstartedTask("t-auth");
    const params = { task: "t-auth", note: "Keep the existing API.", idempotencyKey: KEY(93) };
    expect(await codeOf(() => work.call({ ...phone, accountName: "other" }, method, params))).toBe("standing_revoked");
    expect(await codeOf(() => work.call({ ...phone, workspaceId: "other" }, method, params))).toBe("standing_revoked");
    // A scoped task can't be moved through placeTask; construct an out-of-view placement in the fixture directly.
    store.handle.prepare("UPDATE task_ref SET repo = ? WHERE id = ?").run(join(dir, "hidden"), refId);
    expect(await codeOf(() => work.call(phone, method, params))).toBe("not_found");
    store.handle.prepare("UPDATE task_ref SET repo = ? WHERE id = ?").run(repo, refId);
    store.handle.prepare("UPDATE approver SET role = 'viewer' WHERE name = 'alex'").run();
    expect(await codeOf(() => work.call(phone, method, params))).toBe("not_approver");
    store.handle.prepare("UPDATE approver SET role = 'approver' WHERE name = 'alex'").run();
    revokePairedDeviceRecord(store.handle, phone.deviceId, clock(), "removed");
    expect(await codeOf(() => work.call(phone, method, params))).toBe("standing_revoked");
    expect(store.getTask(params.task)?.state).toBe("queued");
    expect(store.listSteerNotes(refId)).toEqual([]);
  });

  test.each(["task.replan", "task.decline"])("%s rechecks eligibility in the write transaction", async method => {
    const work = workHarness();
    const phone = await unlockPhone(store, clock, pairPhone("dev-race", "alex"));
    makeUnstartedTask("t-race");
    const transact = store.transact.bind(store);
    vi.spyOn(store, "transact").mockImplementationOnce(work => {
      expect(approve(store, "t-race", "alex", clock(), store.getScope("t-race")!.digest, token).ok).toBe(true);
      return transact(work);
    });
    await expect(work.call(phone, method, { task: "t-race", note: "Please change it.", idempotencyKey: KEY(94) })).rejects.toMatchObject({ code: "refused" });
    expect(store.listSteerNotes(store.lookupRef("t-race")!.id)).toEqual([]);
    expect(store.lookupRef("t-race")?.plan).toBeNull();
  });

  test.each(["task.replan", "task.decline"])("%s validates feedback before changing a task", async method => {
    const work = workHarness();
    const phone = pairPhone("dev-note", "alex");
    const refId = makeUnstartedTask("t-note");
    for (const note of [undefined, "  ", "bad\u0000note", "AKIAIOSFODNN7EXAMPLE", ...(method === "task.decline" ? ["x".repeat(501)] : [])]) {
      expect(await codeOf(() => work.call(phone, method, { task: "t-note", note, idempotencyKey: KEY(95) }))).toMatch(/invalid_params|invalid_note|secret_in_message/);
    }
    expect(store.getTask("t-note")?.state).toBe("queued");
    expect(store.lookupRef("t-note")?.plan).toBeNull();
    expect(store.listSteerNotes(refId)).toEqual([]);
  });

  test("decision.answer answers reversible choices via='phone', gates irreversible ones behind confirm=true, and replays idempotently", async () => {
    let mutations = 0;
    const work = workHarness(() => { mutations++; });
    const phone = pairPhone("dev-1", "alex");
    const { runId } = makeTaskAndRun("t-q1");
    const decisionId = store.saveDecision({
      run: runId,
      urgency: "blocking",
      recap: "Two migration paths exist.",
      question: "How should we migrate old cookies?",
      recommendation: "keep",
      options: [
        { id: "keep", label: "Keep old sessions for 24h", consequence: "Gradual rollover", reversible: true },
        { id: "drop", label: "Invalidate all sessions now", consequence: "Everyone logs in again", reversible: false },
      ],
    }, clock());

    // Irreversible choice without confirm: true is refused cleanly.
    expect(await codeOf(() => work.call(phone, "decision.answer", {
      decision: decisionId, choice: "drop", idempotencyKey: KEY(1),
    }))).toBe("needs_confirm");
    expect(store.getDecision(decisionId)!.state).toBe("open");

    // Secret in note is refused cleanly.
    expect(await codeOf(() => work.call(phone, "decision.answer", {
      decision: decisionId, choice: "keep", note: "use sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234567890", idempotencyKey: KEY(2),
    }))).toBe("secret_in_message");

    await unlockPhone(store, clock, phone);
    const first = await work.call(phone, "decision.answer", {
      decision: decisionId, choice: "keep", note: "Safe rollover", idempotencyKey: KEY(3),
    });
    expect(first).toMatchObject({ decision: decisionId, choice: "keep", task: "t-q1", replayed: false });
    expect(mutations).toBe(1);
    const saved = store.getDecision(decisionId)!;
    expect(saved.state).toBe("answered");
    expect(saved.answeredVia).toBe("phone");
    expect(saved.choice).toBe("keep");

    // Replay returns cached receipt without incrementing mutations.
    const replay = await work.call(phone, "decision.answer", {
      decision: decisionId, choice: "keep", note: "Safe rollover", idempotencyKey: KEY(3),
    });
    expect(replay).toMatchObject({ decision: decisionId, choice: "keep", replayed: true });
    expect(mutations).toBe(1);

    clearPasskeyLeases(store);
    // Irreversible choice WITH confirm: true is still refused without this phone's unlocked approvals: the phone's word
    // isn't a person's proof (Codex Wave 2 #3). The unlocked path: phone-approvals.test.ts.
    const { runId: run2 } = makeTaskAndRun("t-q2");
    const d2Id = store.saveDecision({
      run: run2,
      urgency: "blocking",
      recap: "Schema wipe.",
      question: "Drop legacy table?",
      recommendation: "drop",
      options: [
        { id: "drop", label: "Drop now", consequence: "Cannot undo", reversible: false },
        { id: "keep", label: "Keep it", consequence: "Takes disk space", reversible: true },
      ],
    }, clock());
    expect(await codeOf(() => work.call(phone, "decision.answer", {
      decision: d2Id, choice: "drop", confirm: true, idempotencyKey: KEY(4),
    }))).toBe("passkey_step_up_required");
    expect(store.getDecision(d2Id)!.state).toBe("open");
  });

  test("task.unhold needs the exact hold id and this phone's unlocked approvals (the unlocked path: phone-approvals.test.ts)", async () => {
    const work = workHarness();
    const phone = pairPhone("dev-2", "alex");
    const { refId } = makeTaskAndRun("t-hold");
    store.hold(refId, "Waiting on API key", null, clock());
    const holdId = store.activeHolds(refId, clock())[0]!.id;

    expect(await codeOf(() => work.call(phone, "task.unhold", {
      task: "t-hold", idempotencyKey: KEY(10),
    }))).toBe("invalid_params");
    expect(await codeOf(() => work.call(phone, "task.unhold", {
      task: "t-hold", hold: holdId, idempotencyKey: KEY(11),
    }))).toBe("passkey_step_up_required");
    expect(store.activeHolds(refId, clock())).toHaveLength(1);
  });

  test("task.requeue retries a failed task with an optional steering note", async () => {
    const work = workHarness();
    const phone = await unlockPhone(store, clock, pairPhone("dev-3", "alex"));
    const { refId, runId } = makeTaskAndRun("t-fail");
    store.finishRun(runId, { outcome: "failed", reason: "test timeout", now: clock() });
    store.handle.prepare("UPDATE task SET state = 'failed' WHERE id = ?").run("t-fail");
    store.handle.prepare("UPDATE claim SET released_at = ? WHERE task_ref = ?").run(clock().toISOString(), refId);

    const res = await work.call(phone, "task.requeue", {
      task: "t-fail", run: runId, digest: store.getScope("t-fail")!.digest, note: "Increase timeout to 30s", idempotencyKey: KEY(20),
    });
    expect(res).toMatchObject({ task: "t-fail", requeued: true, noteFiled: true, replayed: false });
    expect(store.getTask("t-fail")!.state).toBe("queued");
  });

  test("the receipt covers only the messages that fit in the agent's brief",()=>{
    const {runId}=makeTaskAndRun("ios"), tasks=["ios"];
    const crew=new Crew(store);
    const board=crew.register({...crewSweep(store,repo,tasks,clock()),tasks,repo,owner:"alex"},clock());
    crew.configure(board,true,clock());
    for (let i=1;i<=4;i++) expect(crew.post(board,{kind:"person",name:"alex"},
      CrewPostInputSchema.parse({kind:"decision",body:i+" find".repeat(399)}),String(i),clock()).ok).toBe(true);
    const receipt:{received?:(at:Date)=>void}={};
    const brief=crewBrief(store,"ios",runId,undefined,clock(),receipt).join("\n");
    expect(brief).toContain("#1 alex");
    expect(brief).not.toContain("#3 alex");
    receipt.received!(clock());
    const remaining=pending(store,"ios",runId,clock());
    expect(remaining?.text).toContain("#3 alex");
    expect(remaining?.text).not.toContain("#2 alex");
  });

  test("an agent launched before chat was enabled receives its mention across a worker handoff",async()=>{
    const work=workHarness(),phone=pairPhone("late","alex");
    const a=makeTaskAndRun("ios");
    makeUnstartedTask("mac");
    const {sweep}=crewSweep(store,repo,["ios","mac"],clock());
    const open=()=>openSteerMailbox(dir,"notes",a.runId,a.refId,"attempt")!;
    const box=open();
    const tick=(box:NonNullable<ReturnType<typeof open>>)=>tickLiveSteer(store,{box,session:null},clock(),true);
    expect(crewBrief(store,"ios",a.runId,box.folder,clock())).toEqual([]);
    tick(box);
    const {board}=await work.call(phone,"crew.board.configure",{sweep,enabled:true,idempotencyKey:KEY(31)}) as {board:number};
    const mention=async(n:number)=>work.call(phone,"crew.board.post",{board,kind:"finding",body:"@ios Search "+n,idempotencyKey:KEY(31+n)});
    await mention(1);
    tick(box);
    const {existsSync,renameSync}=await import("node:fs");
    const mail=join(box.dir,"crew-1.json");
    expect(existsSync(mail)).toBe(true);
    renameSync(mail,join(box.dir,"handled","crew-1.json"));
    await mention(2);
    const adopted=open();
    tick(adopted);
    tick(adopted);
    expect(existsSync(mail)).toBe(false);
    expect(pending(store,"ios",a.runId,clock())?.text).not.toContain("Search 1");
    expect(existsSync(join(box.dir,"crew-2.json"))).toBe(true);
    closeSteerMailbox(store,adopted,clock());
    expect(pending(store,"ios",a.runId,clock())?.next).toBe(2);
  });

  test("an adopted run that ends before its first tick keeps the receipt for what the agent already handled",async()=>{
    const {runId,refId}=makeTaskAndRun("ios"), tasks=["ios"];
    const crew=new Crew(store);
    const board=crew.register({...crewSweep(store,repo,tasks,clock()),tasks,repo,owner:"alex"},clock());
    crew.configure(board,true,clock());
    const post=(n:number)=>expect(crew.post(board,{kind:"person",name:"alex"},
      CrewPostInputSchema.parse({kind:"decision",body:"Search "+n}),String(n),clock()).ok).toBe(true);
    const open=()=>openSteerMailbox(dir,"notes",runId,refId,"attempt")!;
    post(1);
    const box=open();
    tickLiveSteer(store,{box,session:null},clock(),true);
    const {renameSync}=await import("node:fs");
    renameSync(join(box.dir,"crew-1.json"),join(box.dir,"handled","crew-1.json"));
    post(2);
    closeSteerMailbox(store,open(),clock());
    const left=pending(store,"ios",runId,clock());
    expect(left?.text).toContain("Search 2");
    expect(left?.text).not.toContain("Search 1");
  });

  test("a job with no agents or one is refused plainly, and leaves nothing behind", async () => {
    const work = workHarness(), phone = pairPhone("small", "alex");
    makeTaskAndRun("ios");
    for (const [n, tasks] of [[], ["ios"]].entries()) {
      const { sweep } = crewSweep(store, repo, tasks, clock());
      const sent = work.call(phone, "crew.board.configure", { sweep, enabled: true, idempotencyKey: KEY(41 + n) });
      await expect.soft(sent).rejects.toMatchObject({ code: "invalid_params", message: "Crew chat needs two to five agents in one job." });
    }
    expect(store.handle.prepare("SELECT count(*) AS n FROM crew_board").get()!["n"]).toBe(0);
  });

  test("only this job's tasks and its paired owner share messages and resolve file overlaps", async () => {
    const work = workHarness(), phone = pairPhone("crew", "alex");
    const a = makeTaskAndRun("ios"), b = makeTaskAndRun("mac");
    makeUnstartedTask("other");
    const { sweep, thread } = crewSweep(store, repo, ["ios","mac"], clock());
    expect(await work.call(phone, "crew.board.list", { thread })).toMatchObject({ jobs: [], available: [{ sweep }] });
    const crew = new Crew(store);
    expect(crewBrief(store, "ios", a.runId, undefined, clock())).toEqual([]);
    expect(crewTools(store, a.runId, "ios", clock)).toBeUndefined();
    const { board } = await work.call(phone, "crew.board.configure", { sweep, enabled: true, idempotencyKey: KEY(1) }) as { board: number };
    expect(crew.boardOf({ lane: "other" })).toBeNull();
    expect(await work.call(phone,"crew.board.list",{ thread })).toMatchObject({ jobs:[{ board, enabled:true, finished:false, title:expect.any(String), members:expect.arrayContaining([expect.objectContaining({task:"ios"})]) }], available:[] });
    const act = async (run: number, lane: string, name: string, args: unknown) =>
      JSON.parse(await crewTools(store, run, lane, clock)!.request(args, () => true, "board." + name));
    expect(crewTools(store, a.runId, "mac", clock)).toBeUndefined();
    expect(await act(a.runId, "ios", "claim", { key: "a", files: ["src/"], body: "Search logic", lane: "mac" })).toMatchObject({ ok: false });
    const [first, second] = await Promise.all([
      act(a.runId, "ios", "claim", { key: "a", files: ["src/"], body: "Search logic" }),
      act(b.runId, "mac", "claim", { key: "b", files: ["src/query.ts"], body: "Empty query" }),
    ]);
    expect([first.seq, second.seq]).toEqual([1,2]);
    const leadId="lead:"+thread;
    expect(await work.call(phone,"lead.pins.set",{leadId,pinned:true,idempotencyKey:KEY(11)})).toMatchObject({pins:[{leadId}]});
    expect(await work.call(phone,"lead.pins.read",{})).toMatchObject({pins:[{leadId}]});
    expect(await work.call(phone,"lead.crew.read",{leadId,crewCursor:first.id})).toMatchObject({
      crew:{groups:[{board,job:"Search",posts:[{id:second.id}]}],running:expect.arrayContaining([{task:"ios",run:a.runId,board,provider:expect.any(String),title:expect.any(String)},
        {task:"mac",run:b.runId,board,provider:expect.any(String),title:expect.any(String)}]),meters:[{board,taskMicrousd:null}]}});
    expect(second.overlaps).toEqual([{ lane: "ios", path: "src/", post: first.id }]);
    expect(await work.call(phone, "crew.board.read", { board, filter: "intents", limit: 1 })).toMatchObject({
      next: 1, posts: [{ overlaps: [{ lane: "mac", path: "src/query.ts", post: second.id }] }],
    });
    expect(pending(store,"ios",a.runId,clock())?.text).toContain("mac: Empty query");
    const receipt:{received?:(now:Date)=>void}={};
    expect(crewBrief(store,"ios",a.runId,undefined,clock(),receipt).join("\n")).toContain("mac: Empty query");
    expect(pending(store,"ios",a.runId,clock())?.next).toBe(2);
    expect(crewBrief(store,"ios",a.runId,undefined,clock(),{adopting:true})).toEqual([]);
    expect(pending(store,"ios",a.runId,clock())?.next).toBe(2);
    receipt.received!(clock());
    expect(pending(store,"ios",a.runId,clock())).toBeNull();
    const resolve = { board, post: first.id, path: "src/", body: "Let Mac go first.", idempotencyKey: KEY(2) };
    expect(await work.call(phone,"crew.board.resolve",resolve)).toMatchObject({ seq: 3 });
    expect(await work.call(phone,"crew.board.resolve",resolve)).toMatchObject({ seq: 3, replayed: true });
    expect(await work.call(phone,"crew.board.thread",{ board, thread: first.id })).toMatchObject({ posts: [{ kind: "decision" }] });
    const message = { board, kind:"question", body:"How does an empty query behave?", idempotencyKey:KEY(4) };
    const sent = await work.call(phone,"crew.board.post",message) as { id:number };
    expect(await work.call(phone,"crew.board.reply",{ ...message, body:"Please check it.", replyTo:sent.id, idempotencyKey:KEY(5) })).toMatchObject({ seq:5 });
    expect(await work.call(phone,"crew.board.spend",{ board })).toEqual({ totalMicrousd:null, taskMicrousd:null, chatterMicrousd:0, contextPercent:null });
    expect(await codeOf(() => work.call(phone,"crew.board.stop",{ board, task: "other", run: a.runId, idempotencyKey: KEY(3) }))).toBe("not_found");
    const box = openSteerMailbox(dir,"notes",a.runId,a.refId,"attempt")!;
    // The adopted process has no in-memory record of the job at launch.
    crewBrief(store,"ios",a.runId,box.folder,clock(),{adopting:true});
    const waiting = act(a.runId, "ios", "wait", { cursor: 5 });
    expect(await act(b.runId, "mac", "dm", { key: "dm", toLane:"ios", body:"I found the empty query." })).toMatchObject({ seq:6 });
    expect(await waiting).toMatchObject({ next:6, posts:[{seq:6}] });
    expect(await work.call(phone,"crew.board.spend",{ board })).toMatchObject({ chatterMicrousd:null });
    tickLiveSteer(store,{ box, session:null },clock(),true);
    const { readFileSync, renameSync, existsSync } = await import("node:fs");
    const mail = join(box.dir,"crew-6.json");
    expect(JSON.parse(readFileSync(mail,"utf8")).text).toContain("| #6 mac: I found the empty query.");
    expect(pending(store,"ios",a.runId,clock())?.next).toBe(6);
    renameSync(mail,join(box.dir,"handled","crew-6.json"));
    tickLiveSteer(store,{ box, session:null },clock(),true);
    expect(existsSync(mail)).toBe(false);
    expect(pending(store,"ios",a.runId,clock())).toBeNull();
    closeSteerMailbox(store, box, clock());
    expect(addApprover(store,"bea",clock(),{ name:"alex", token }).ok).toBe(true);
    const bea = pairPhone("crew-bea","bea");
    expect(await codeOf(() => work.call(bea,"crew.board.read",{ board }))).toBe("not_found");
    store.handle.prepare("UPDATE approver SET role='viewer' WHERE name='alex'").run();
    expect(await codeOf(() => work.call(phone,"crew.board.read",{ board }))).toBe("not_approver");
  });

  test("task.steer files a run-bound steering note and task.stop records requested_via='phone'", async () => {
    const work = workHarness();
    const phone = pairPhone("dev-4", "alex");
    const { runId } = makeTaskAndRun("t-live");

    const steered = await work.call(phone, "task.steer", {
      task: "t-live", run: runId, note: "Keep backward compatibility with v1.", idempotencyKey: KEY(30),
    });
    expect(steered).toMatchObject({ task: "t-live", run: runId, replayed: false });

    const stopped = await work.call(phone, "task.stop", {
      task: "t-live", run: runId, idempotencyKey: KEY(31),
    });
    expect(stopped).toMatchObject({ task: "t-live", run: runId, stopping: true, replayed: false });
    expect(store.stopOf(runId)?.requestedVia).toBe("phone");

    // Replay returns the same receipt.
    const replay = await work.call(phone, "task.stop", {
      task: "t-live", run: runId, idempotencyKey: KEY(31),
    });
    expect(replay).toMatchObject({ task: "t-live", run: runId, stopping: true, replayed: true });
  });

  test("chat.card.confirm confirms allowlisted cards with paired device solo seat check, refuses disallowed cards, and chat.card.dismiss dismisses cleanly", async () => {
    const phone = pairPhone("dev-5", "alex");
    const queue = new PersonalQueue(store);
    let mutated = 0;
    const chat = createCompanionChat({
      runtime: {
        store, clock,
        familyOf: task => store.taskFamilyOf(task, [repo], false),
        visible: one => one === repo,
        managedRepos: () => [repo],
        chatEnablement: () => ({ ok: true, billing: "subscription",
          config: { provider: "claude-subscription", model: "default", dailyTurns: 100, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: clock().toISOString(), updatedBy: "alex" },
          key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey("claude-subscription") }),
      },
      queue: { queue, kick: () => undefined },
      liveTurns: new Map(),
      evidenceRoot,
      nowMs: () => clockAt,
      onMutated: () => { mutated++; },
    });

    const account = store.accountOf("alex")!;
    const { verifyApproverStanding } = await import("../principal.js");
    const stood = verifyApproverStanding(store, "alex", account.generation, [repo]);
    if (!stood.ok) throw new Error("standing");
    const realThread = store.openLeadThread("alex", stood.who.ceilingDigest, clock(), { kind: "lead" }).thread;
    const sessionId = store.mintLeadSession({
      approver: "alex", approverGeneration: account.generation, credentialKey: subscriptionCredentialKey("claude-subscription"),
      ceilingMicrousd: 0, ceilingDigest: stood.who.ceilingDigest, termsDigest: "t0",
    }, clock());
    const opened = store.openLeadTurn({
      approver: "alex", session: sessionId, thread: realThread.id, credentialKey: subscriptionCredentialKey("claude-subscription"),
      reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 0, deadlineMs: 60_000, provider: "claude",
    }, clock());
    if (!opened.ok) throw new Error(opened.reason);
    const turnId = opened.id;
    store.handle.prepare("UPDATE mate_turn SET state = 'answered', finished_at = ? WHERE id = ?").run(clock().toISOString(), turnId);
    store.appendLeadMessage({ thread: realThread.id, turn: turnId, role: "assistant", text: "Sure, here is the card." }, clock());

    const taskCardId = store.draftLeadProposal({
      thread: realThread.id, turn: turnId, kind: "task",
      payload: { repo, title: "Add dark mode toggle", goal: "Let users pick dark mode", planning: "required", acceptance: [{ id: "c1", statement: "Toggle persists", how: null, evidence: ["manual-review"] }] },
      ceilingDigest: stood.who.ceilingDigest,
    }, clock())!;
    store.handle.prepare("UPDATE lead_proposal SET state = 'pending' WHERE id = ?").run(taskCardId);

    const dismissCardId = store.draftLeadProposal({
      thread: realThread.id, turn: turnId, kind: "task",
      payload: { repo, title: "Second card to dismiss", goal: "Dismiss me", planning: "required", acceptance: [{ id: "c1", statement: "Done", how: null, evidence: ["manual-review"] }] },
      ceilingDigest: stood.who.ceilingDigest,
    }, clock())!;
    store.handle.prepare("UPDATE lead_proposal SET state = 'pending' WHERE id = ?").run(dismissCardId);

    const unholdCardId = store.draftLeadProposal({
      thread: realThread.id, turn: turnId, kind: "unhold",
      payload: { task: "t-1", holdId: 1 },
      ceilingDigest: stood.who.ceilingDigest,
    }, clock())!;
    store.handle.prepare("UPDATE lead_proposal SET state = 'pending' WHERE id = ?").run(unholdCardId);

    // chat.read exposes canConfirm=true on taskCardId and omits it on unholdCardId.
    const read = await chat.chatRead(phone, { thread: { kind: "lead" } }) as { messages: Array<{ cards: Array<{ id: number; canConfirm?: boolean; actionLabel?: string }> }> };
    const cards = read.messages.flatMap(m => m.cards);
    expect(cards.find(c => c.id === taskCardId)?.canConfirm).toBe(true);
    expect(cards.find(c => c.id === unholdCardId)?.canConfirm).toBeUndefined();

    // Confirm allowlisted card succeeds on solo install with paired device!
    const confirmed = await chat.chatCardConfirm(phone, { card: taskCardId, idempotencyKey: KEY(40) }) as { ok: boolean; task: string | null; state: string; replayed: boolean };
    expect(confirmed.ok).toBe(true);
    expect(confirmed.state).toBe("confirmed");
    expect(confirmed.task).toBeTruthy();
    expect(confirmed.replayed).toBe(false);
    expect(mutated).toBe(1);

    // Replay returns cached receipt.
    const confirmedReplay = await chat.chatCardConfirm(phone, { card: taskCardId, idempotencyKey: KEY(40) }) as { ok: boolean; task: string | null; replayed: boolean };
    expect(confirmedReplay.replayed).toBe(true);
    expect(confirmedReplay.task).toBe(confirmed.task);

    // Non-allowlisted card (unhold) is refused cleanly and stays pending.
    expect(await codeOf(async () => chat.chatCardConfirm(phone, { card: unholdCardId, idempotencyKey: KEY(41) }))).toBe("not_confirmable");
    expect(store.getLeadProposal(unholdCardId)?.state).toBe("pending");

    // Dismissing a pending card works cleanly.
    const dismissed = await chat.chatCardDismiss(phone, { card: dismissCardId, idempotencyKey: KEY(42) });
    expect(dismissed).toMatchObject({ card: dismissCardId, dismissed: true, replayed: false });
    expect(store.getLeadProposal(dismissCardId)?.state).toBe("dismissed");
    expect(mutated).toBe(2);
    chat.close();
  });
});
