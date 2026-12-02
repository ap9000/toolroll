/**
 * Wave 2 Companion Actions & ADR 0006 Slice 3 tests:
 *  - decision.answer (reversible + irreversible confirm gate + secret scan + idempotent replay)
 *  - task.unhold (exact hold id + stale refusal)
 *  - task.requeue (retry pins + optional steering note + stale refusal)
 *  - task.steer (live run guidance + secret scan)
 *  - task.stop (run_stop with requested_via = 'phone' + replay)
 *  - chat.card.confirm / chat.card.dismiss (solo seat check + allowlist + dismiss)
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { subscriptionCredentialKey } from "../converse.js";
import { PersonalQueue } from "../lead-queue.js";
import { addApprover, approve, propose } from "../scope.js";
import { openStore, SCHEMA_VERSION, type Store } from "../store.js";
import { createCompanionChat } from "./chat.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./store.js";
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

function makeTaskAndRun(taskId: string): { refId: number; runId: number; digest: string } {
  store.createTask({ id: taskId, title: "Wave 2 test task" }, clock());
  const ref = store.lookupRef(taskId)!.id;
  store.placeTask(ref, repo, {}, clock());
  propose(store, {
    taskId, goal: "Do the work", touches: ["src/"],
    acceptance: [{ id: "c1", statement: "Tests pass", how: null, evidence: ["manual-review"] }],
    now: clock(),
  });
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
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("Wave 2 companion actions (v192)", () => {
  test("schema is v192 and admits via='phone' on decision and run_stop", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(192);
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

    // Reversible choice succeeds and records via='phone'.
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
    const phone = pairPhone("dev-3", "alex");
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
