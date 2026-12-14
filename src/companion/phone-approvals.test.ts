/**
 * The iPhone's approvals (ADR 0005 Gate 2, ADR 0006 Slice 3; owner decisions 2026-11-29): each phone's own setting, kept
 * on the Mac, and the acts a phone may do only while its approvals are unlocked — resume, unhold and an irreversible
 * answer — each re-proved inside its own write transaction, never on a phone's word (a forged confirm:true is nothing).
 * Retry needs the exact build and plan it was pressed on, and never renews a person's fast-start window.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { addApprover, approve, propose } from "../scope.js";
import { openStore, type Store } from "../store.js";
import { enrollAndUnlock, simulatedPasskey, assertionPayload } from "../../test/webauthn-test-support.js";
import { createCompanionActions, type CompanionActionHandlers } from "./actions.js";
import type { PairedDevicePrincipal } from "./daemon.js";
import { activePasskeyLease, deviceApprovalWindowMinutes, phoneApprovalPolicyOf, renewPasskeyLease, setPasskeyApprovalWindowMinutes, setPhoneApprovalPolicy } from "./passkey-gate.js";
import type { CompanionReadRuntime } from "./reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./store.js";
import { derivePasskeyUserHandle } from "./webauthn.js";
import { familyStamp } from "./list-actions.js";
import { CompanionWorkError, createCompanionWork } from "./work.js";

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
  });

  test("an irreversible answer: a forged confirm:true without the window is refused; inside it, it's answered as the phone's; reversible needs no window", async () => {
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
    // Reversible: no window needed (a new decision on another task).
    const second = taskWithRun("t-q2");
    const easy = store.saveDecision({ run: second.runId, urgency: "blocking", recap: "r", question: "Which?", recommendation: "a",
      options: [{ id: "a", label: "A", consequence: "a", reversible: true }] }, clock());
    store.transact(() => setPhoneApprovalPolicy(store, { deviceId: phone.deviceId, minutes: 0, by: "alex", via: "phone", now: clock() }));
    expect(await w.call(phone, "decision.answer", { decision: easy, choice: "a", idempotencyKey: KEY(12) })).toMatchObject({ choice: "a" });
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
    const phone = pairPhone("dev-r"), w = work();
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
    renewPasskeyLease(store, { deviceId: phone.deviceId, accountName: "alex", now: clock() });
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 25 * 60_000);
    clockAt = openedAt + 20 * 60_000;
    renewPasskeyLease(store, { deviceId: phone.deviceId, accountName: "alex", now: clock() });
    // Not +35: the window can't run past twice its 15 minutes from the passkey that opened it.
    expect(expiresAt(phone.deviceId)).toBe(openedAt + 30 * 60_000);
    clockAt = openedAt + 29 * 60_000;
    renewPasskeyLease(store, { deviceId: phone.deviceId, accountName: "alex", now: clock() });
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
    renewPasskeyLease(store, { deviceId: phone.deviceId, accountName: "alex", now: clock() });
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
});
