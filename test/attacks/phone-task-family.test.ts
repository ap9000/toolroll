import { afterEach, beforeEach, expect, test } from "vitest";
import { attemptKeyOf, ingestStatus, openAgentQuestions, recordAgentTurn } from "../../src/agent-board.js";
import { prepareSharedAction } from "../../src/chat-actions.js";
import { createCompanionActions } from "../../src/companion/actions.js";
import { createCompanionChat } from "../../src/companion/chat.js";
import type { PairedDevicePrincipal } from "../../src/companion/daemon.js";
import type { CompanionReadRuntime } from "../../src/companion/reads.js";
import { activatePendingDevice, getPasskeyChallenge, loadOrCreateCompanionHostKeys, savePendingDevice } from "../../src/companion/store.js";
import { derivePasskeyUserHandle } from "../../src/companion/webauthn.js";
import { createCompanionWork } from "../../src/companion/work.js";
import { subscriptionCredentialKey } from "../../src/converse.js";
import { escalateFindingToPerson, getFinding, sendFinding } from "../../src/findings.js";
import { PersonalQueue } from "../../src/lead-queue.js";
import { verifyApproverStanding } from "../../src/principal.js";
import { addApprover, propose } from "../../src/scope.js";
import { archiveOf, archiveTaskFamily, movedToRoadmapOf, openStore, type Store } from "../../src/store.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey, unlockPhone } from "../webauthn-test-support.js";

const now = new Date("2026-12-28T12:00:00Z"), clock = () => now;
const repo = "/repos/shop", other = "/repos/accounts", repos = [repo, other], task = "first";
let store: Store, phone: PairedDevicePrincipal, run: number, ref: number;
const runtime = () => ({ store, clock, evidenceRoot: "/tmp/none", managedRepos: () => repos,
  visible: (r: string | null) => !!r && repos.includes(r), familyOf: (id: string) => store.taskFamilyOf(id, repos, false),
  runVisible: () => true, chatEnablement: () => ({ ok: true as const, billing: "subscription" as const,
    config: { provider: "claude-subscription" } as never, key: null, keySource: null, price: null,
    credentialKey: subscriptionCredentialKey("claude-subscription") }) });

function place(id: string) {
  store.createTask({ id, title: "Check totals" }, now);
  const ref = store.lookupRef(id)!.id;
  store.placeTask(ref, repo, {}, now);
  if (id !== task) propose(store, { taskId: id, goal: "Check totals", now });
  return ref;
}

beforeEach(() => {
  store = openStore(":memory:");
  expect(addApprover(store, "alex", now).ok).toBe(true);
  loadOrCreateCompanionHostKeys(store.handle, now);
  const { id: workspaceId, recoveryGeneration } = store.workspaceIdentity();
  phone = { kind: "paired-device", deviceId: "dev-shop", accountName: "alex", workspaceId, recoveryGeneration, requestFromThisComputer: false };
  savePendingDevice(store.handle, { ...phone, deviceName: "iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), accountGeneration: store.approverGeneration("alex")!, createdAt: now.toISOString() });
  expect(activatePendingDevice(store, phone.deviceId, now)).toBe("activated");
  store.setChatConfig({ provider: "claude-subscription", model: "default", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", now);
  ref = place(task);
  run = store.startRun({ taskRef: ref, leaseId: "one", runner: "local", branch: "fix", worktree: "/w", now,
    route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
});
afterEach(() => store.close());

function proposal(operation: "task_archive" | "task_restore" | "steer" | "finding_send", input: Record<string, unknown>) {
  const verified = verifyApproverStanding(store, "alex", store.approverGeneration("alex")!, repos);
  if (!verified.ok) throw Error(verified.reason);
  const { who } = verified;
  const session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "cards",
    ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, now);
  const thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread.id;
  const turn = store.openLeadTurn({ principal: who, approver: who.name, session, thread, credentialKey: "cards",
    reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, now);
  if (!turn.ok) throw Error(turn.reason);
  const started = store.startLeadTurn(turn.id, now);
  if (!started.ok) throw Error("start");
  const payload = operation === "steer" ? input : { ...prepareSharedAction(store, who, operation, input, undefined, now) };
  const card = store.draftLeadProposal({ thread, turn: turn.id, kind: operation === "steer" ? "steer" : "action", payload, ceilingDigest: who.ceilingDigest }, now)!;
  store.finalizeLeadTurn(turn.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Review this.", activity: "" } }, now);
  const chat = createCompanionChat({ runtime: runtime(), queue: { queue: new PersonalQueue(store), kick: () => undefined },
    liveTurns: new Map(), nowMs: () => now.getTime() });
  const idempotencyKey = crypto.randomUUID();
  return { card, confirm: () => chat.chatCardConfirm(phone, { card, idempotencyKey }) };
}

function finish() {
  store.finishRun(run, { outcome: "built", committed: true, now });
  store.setTaskState(task, "done", now);
}

function revision() {
  finish();
  const child = place("second");
  const brief = store.saveArtifact({ run, kind: "revision-brief", key: "brief", bytesOriginal: 1, bytesStored: 1,
    truncated: false, sha256: "b".repeat(64), capture: "fixture" }, now);
  store.markRevision(child, task, brief);
  expect(store.taskFamilyOf(task, null, true)?.versions).toHaveLength(2);
}

function release() {
  const terms = { version: 1, purpose: "release-check", repo, packageVersion: "1.0.0", branch: "release-1", pr: 42, base: "main",
    approvedSha: "a".repeat(40), approvedTree: "b".repeat(40), grant: { id: 1, digest: "grant" }, access: "sandboxed" };
  store.handle.prepare("UPDATE task_scope SET release_check_json=? WHERE task_id=?").run(JSON.stringify(terms), "second");
  expect(store.getScope("second")?.releaseCheck?.purpose).toBe("release-check");
}

const archive = () => expect(archiveTaskFamily(store, task, { by: "alex", byKind: "person", rule: null, reason: "Later" }, now).ok).toBe(true);

test.each(["task_archive", "task_restore", "finding_send"] as const)("a Lead %s on the original task cannot bypass a release revision", async operation => {
  revision();
  if (operation === "task_restore") archive();
  const { card, confirm } = proposal(operation, { task, ...(operation === "finding_send" && { summary: "Check rounding." }) });
  await unlockPhone(store, clock, phone);
  release();
  expect(confirm).toThrow(expect.objectContaining({ code: "passkey_step_up_required", live: true }));
  expect(store.getLeadProposal(card)?.state).toBe("pending");
  for (const id of [task, "second"]) expect(!!archiveOf(store, id)).toBe(operation === "task_restore");
});

test.each(["item", "board"])("restoring a Lead card checks the protected Roadmap %s before removing a link", async which => {
  finish();
  archive();
  const db = store.handle, at = now.toISOString();
  db.prepare("INSERT INTO roadmap_board (id, repo, name, config_json, created_at, updated_at) VALUES ('accounts', ?, 'Accounts', '{}', ?, ?)")
    .run(which === "board" ? other : repo, at, at);
  db.prepare("INSERT INTO roadmap_column (id, board_id, name, role, position) VALUES ('later', 'accounts', 'Later', 'inbox', 1000)").run();
  const item = db.prepare(`INSERT INTO roadmap_item (board_id, column_id, repo, title, created_via, content_provenance, actor_person, position, created_at, updated_at)
    VALUES ('accounts','later',?,'Totals','console','person','alex',1000,?,?)`).run(which === "item" ? other : repo, at, at);
  db.prepare("UPDATE task_archive SET roadmap_item_id=? WHERE task_ref=?").run(item.lastInsertRowid, ref);
  const { card, confirm } = proposal("task_restore", { task });
  await unlockPhone(store, clock, phone);
  store.setApprovalRules(other, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", now);
  expect(confirm).toThrow(expect.objectContaining({ code: "passkey_step_up_required", live: true }));
  expect(store.getLeadProposal(card)?.state).toBe("pending");
  expect(movedToRoadmapOf(store, task)?.roadmapItemNum).toBe(Number(item.lastInsertRowid));
});

test("closing a finding through an earlier version rechecks the entire family at the write", async () => {
  revision();
  const sent = sendFinding(store, { taskId: "second", source: "person", by: "alex", summary: "Check totals." }, now);
  if (!sent.ok) throw Error(sent.message);
  expect(escalateFindingToPerson(store, sent.id, "alex", "Confirm totals.", now).ok).toBe(true);
  const a = createCompanionActions({ runtime: runtime() as unknown as CompanionReadRuntime, workspaceLabel: () => "Shop" });
  const work = createCompanionWork({ runtime: runtime(), nowMs: () => now.getTime() });
  const key = simulatedPasskey(), handle = derivePasskeyUserHandle(phone.workspaceId, "alex");
  await enrollAndUnlock(a, phone, key, handle, { coverage: 1 });
  const fields = { task, finding: sent.id, round: sent.round, note: "Totals match." };
  const ask = () => a.approvalChallenge(phone, { ...fields, verb: "flow", action: "finding.close" });
  const issued = await ask() as { challenge: string };
  expect(issued).toMatchObject({ sessionEligible: true });
  release();
  expect.soft(await ask()).not.toMatchObject({ sessionEligible: true });
  const act = (assertion: unknown) => work.call(phone, "finding.close", { ...fields, challenge: issued.challenge, assertion, idempotencyKey: "00000000-0000-4000-8000-000000000001" });
  await expect(act({ useFreshSession: true })).rejects.toThrow();
  expect(getFinding(store, sent.id)?.state).toBe("with-person");
  expect(getPasskeyChallenge(store.handle, issued.challenge)?.consumedAt).toBeNull();
  expect(await act(assertionPayload(key, issued.challenge, handle))).toMatchObject({ ok: true });
});

test("a locked Lead steering card cannot answer a running agent's question", async () => {
  const attemptKey = attemptKeyOf(store, run)!;
  recordAgentTurn(store, { run, attemptKey, state: "busy", at: now });
  ingestStatus(store, run, attemptKey, { nextOffset: 20, lines: [{ status: "needs-decision", key: "tax", question: "Include tax?" }] }, now);
  const question = openAgentQuestions(store, ref)[0]!.id;
  const { card, confirm } = proposal("steer", { task, question, note: "Include tax." });
  expect(confirm).toThrow(expect.objectContaining({ code: "passkey_step_up_required" }));
  expect(store.getLeadProposal(card)?.state).toBe("pending");
  expect(openAgentQuestions(store, ref)).toHaveLength(1);
  await unlockPhone(store, clock, phone);
  expect(confirm()).toMatchObject({ ok: true });
  expect(openAgentQuestions(store, ref)).toHaveLength(0);
  expect(confirm()).toMatchObject({ replayed: true });
  expect(store.handle.prepare("SELECT note FROM task_steer").all()).toHaveLength(1);
});
