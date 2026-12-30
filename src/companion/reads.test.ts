/**
 * The paired phone's authorization boundary (reads.ts), against a real console (createDecisionServer): what a phone can
 * see is exactly what its account can see on the web, refusals look the same whether the thing is hidden or missing,
 * standing is proved before and after every read, spend never leaves the Mac, and a watch that loses sight of its run
 * ends as denied with nothing more sent.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { liveDir, liveLogPath, liveSubLogPath } from "../live.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import { phoneNeedsCount } from "./counts.js";
import { taskChangeBinding } from "./task-change.js";
import { acquire } from "../claim.js";
import { register } from "../runner.js";
import { decisionsFlow } from "../../test/flow-decisions.js";
import { serverRequest } from "../../test/server-request.js";
import { PersistentSessions, SESSION_COOKIE } from "../server/session.js";
import { outcomeFixture } from "../../test/project-outcomes-fixture.js";
import { addApprover, approve, propose } from "../scope.js";
import { flowFromSteps } from "../flows.js";
import { decideDeckSchema, taskResultSchema, type ResultEvidenceSummary, type StepCards, type WorkRows } from "../contracts/engine-api.js";
import { assertionPayload, enrollAndUnlock, simulatedPasskey } from "../../test/webauthn-test-support.js";
import { agentQuestion, attemptKeyOf, closeRunQuestions, ingestStatus, recordAgentTurn } from "../agent-board.js";
import { derivePasskeyUserHandle } from "./webauthn.js";
import { createDecisionServer, phoneActionsOf, phoneReadsOf } from "../serve.js";
import { moveTasksToRoadmap } from "../move-to-roadmap.js";
import { archiveTaskFamily, openStore, recordStopProofBlocked, type Store } from "../store.js";
import type { CompanionReadHandlers, PairedDevicePrincipal } from "./daemon.js";
import { checkpointStates } from "./reads.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "./store.js";
import { budgetedStatJson, parseNumstat, storeEvidence, verifiedBytesForTests } from "../evidence.js";
import { resultEvidenceOf } from "../engine-reads.js";
import { assignmentOf } from "../assignment.js";
import { RUN_LEVEL_ACTION } from "../check-levels.js";
import { changedReference } from "./result-step.js";
import { sendFinding, escalateFindingToPerson, getFinding } from "../findings.js";
import { saveEvidencePair } from "../evidence-pair.js";
import { sealVerificationReceipt } from "../verification-evidence.js";
import { boundedContext } from "./diff-parts.js";
import { MAX_LOGICAL_UNARY_RESPONSE_BYTES } from "./framing.js";

const T0 = new Date("2026-11-27T10:00:00.000Z");
let store: Store, server: Server, evidenceRoot: string, repo: string, hidden: string, reads: CompanionReadHandlers;
let principal: PairedDevicePrincipal;
let visibleRun: number, hiddenRun: number, operatorToken: string;

const place = (id: string, where: string): number => {
  store.createTask({ id, title: `Work ${id}` }, T0);
  const ref = store.refFor("built-in", id, "ours");
  store.placeTask(ref.id, where);
  return ref.id;
};
const runOf = (refId: number, lease: string): number => store.startRun({ taskRef: refId, leaseId: lease, runner: "r", branch: "x", worktree: "/w", now: T0,
  route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });

const png = (fill: number, size: number) => {
  const head = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(head, 0);
  head.writeUInt32BE(13, 8); head.write("IHDR", 12, "ascii"); head.writeUInt32BE(390, 16); head.writeUInt32BE(844, 20);
  return Buffer.concat([head, Buffer.alloc(size, fill)]);
};

/** A read's refusal as the phone sees it: its code and message. */
async function refusal(work: () => unknown): Promise<{ code: string; message: string }> {
  try { await work(); } catch (error) { return { code: String((error as { code?: unknown }).code), message: (error as Error).message }; }
  throw new Error("expected a refusal");
}

beforeEach(() => {
  store = openStore(":memory:");
  evidenceRoot = mkdtempSync(join(tmpdir(), "so-reads-ev-"));
  repo = realpathSync(mkdtempSync(join(tmpdir(), "so-reads-repo-")));
  hidden = realpathSync(mkdtempSync(join(tmpdir(), "so-reads-hidden-")));
  for (const one of [repo, hidden]) execFileSync("git", ["init", "-q", one]);
  const alex = addApprover(store, "alex", T0);
  if (!alex.ok) throw new Error("bootstrap failed");
  operatorToken = alex.token;
  const bea = addApprover(store, "bea", T0, { name: "alex", token: alex.token });
  if (!bea.ok) throw new Error("bea");
  server = createDecisionServer({ store, evidenceRoot, allowedHosts: ["127.0.0.1:49321"], repos: [repo, hidden], clock: () => new Date() });
  reads = phoneReadsOf(server)!;
  visibleRun = runOf(place("t-mine", repo), "a");
  hiddenRun = runOf(place("t-hidden", hidden), "b");
  // bea may use one project only (set before pairing: an access change retires the account's phones).
  expect(store.setAccountProjects("bea", [repo], "alex", T0)).toEqual({ ok: true });
  const identity = store.workspaceIdentity();
  savePendingDevice(store.handle, { deviceId: "dev_bea", accountName: "bea", deviceName: "Bea's iPhone", phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2),
    devicePsk: Buffer.alloc(32, 3), recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("bea")!.generation, createdAt: new Date().toISOString() });
  expect(activatePendingDevice(store, "dev_bea", new Date())).toBe("activated");
  principal = { kind: "paired-device", deviceId: "dev_bea", accountName: "bea", workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false };
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await new Promise<void>(resolve => server.close(() => resolve()));
  store.close();
  for (const dir of [evidenceRoot, repo, hidden]) rmSync(dir, { recursive: true, force: true });
});

describe("the phone's reads, as its account", () => {
  test("approval terms add decision data without dropping the complete terms or counting hidden projects", async () => {
    for (const [id, project] of [["t-card-one", repo], ["t-card-two", repo], ["t-card-hidden", hidden]] as const) {
      place(id, project);
      propose(store, { taskId: id, goal: "Show learned lessons", touches: ["src/lessons.ts"], outOfScope: null,
        acceptance: [{ id: "c1", statement: "Lessons appear", evidence: ["check"], how: null }], now: T0 });
    }
    const cards = await reads.taskSteps(principal, { task: "t-card-one" }) as StepCards;
    const terms = cards.cards?.find(one => one.key === "approve")?.terms;
    expect(terms?.rows).toEqual(expect.arrayContaining([expect.objectContaining({ label: "Goal", words: "Show learned lessons" })]));
    expect(terms?.warnings).toEqual(expect.any(Array));
    expect(terms?.decision).toMatchObject({ question: "Build “Work t-card-one”?", from: null, planSteps: null, planFiles: null, estimateMinutes: null,
      // The visible fixture t-mine also needs a scope; both hidden tasks stay out of the count.
      waiting: { index: 1, total: 3 } });
    const next = await reads.taskSteps(principal, { task: "t-card-two" }) as StepCards;
    expect(next.cards?.find(one => one.key === "approve")?.terms?.decision?.waiting).toEqual({ index: 2, total: 3 });
  });

  test("a personal decision needs an applicable finding and a stamped build at the exact commit", async () => {
    for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "ops", T0);
    for (const kind of ["unscoped", "base-only", "missing-stamp", "other-run"]) {
      const task = "pin-" + kind, ref = place(task, repo);
      const run = runOf(ref, kind);
      if (kind !== "unscoped") propose(store, { taskId: task, goal: "Check totals", touches: ["src/"],
        acceptance: [{ id: "c1", statement: "Tax is included", how: null, evidence: ["manual-review"] }], now: T0 });
      store.stampRun(run, { baseRevision: "a".repeat(40), ...(kind === "missing-stamp" || kind === "unscoped" ? {} : { scopeDigest: store.getScope(task)!.digest }) });
      if (kind !== "base-only") store.recordOutcomeFacts(run, { headRevision: "b".repeat(40) });
      store.finishRun(run, { outcome: "built", committed: true, now: T0 });
      store.setTaskState(task, "done", T0);
      const sent = sendFinding(store, { taskId: task, by: "bea", summary: "Check totals.", source: kind === "other-run" || kind === "unscoped" ? "person" : "build-review",
        run: kind === "other-run" ? visibleRun : run }, T0);
      if (!sent.ok) throw Error(sent.message);
      expect(escalateFindingToPerson(store, sent.id, "bea", "Check tax.", T0).ok).toBe(true);
      const cards = await reads.taskSteps(principal, { task }, true) as StepCards & { resultAsk?: { act: string } };
      expect.soft(cards.recovery, kind).toBeUndefined();
      expect.soft(cards.resultAsk?.act, kind).toBe("mac");
    }
  });

  test("a family link binds an unbuilt personal finding to its owner and cannot decide a result", () => {
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    store.setTaskState("t-mine", "done", T0);
    const child = place("revision", repo);
    const brief = store.saveArtifact({ run: visibleRun, kind: "revision-brief", key: "brief", bytesOriginal: 1,
      bytesStored: 1, truncated: false, sha256: "a".repeat(64), capture: "fixture" }, T0);
    store.markRevision(child, "t-mine", brief);
    const sent = sendFinding(store, { taskId: "revision", by: "bea", source: "person", summary: "Check totals." }, T0);
    if (!sent.ok) throw Error(sent.message);
    expect(escalateFindingToPerson(store, sent.id, "bea", "Check tax.", T0).ok).toBe(true);
    const bind = (account = "bea", patch = {}) => taskChangeBinding(store, evidenceRoot, "finding.close", "t-mine",
      { finding: sent.id, round: sent.round, note: "Checked.", ...patch }, account);
    expect(bind().taskId).toBe("revision");
    expect(() => bind("alex")).toThrow(expect.objectContaining({ code: "not_found" }));
    expect(() => bind("bea", { run: visibleRun })).toThrow(expect.objectContaining({ code: "stale_task" }));
    const run = runOf(child, "revision");
    expect(() => bind()).toThrow(expect.objectContaining({ code: "stale_task" }));
    store.finishRun(run, { outcome: "built", committed: true, now: T0 });
    store.setTaskState("revision", "done", T0);
    expect(() => bind()).toThrow(expect.objectContaining({ code: "stale_task" }));
  });

  test("only complete checkpoint states leave the Mac", () => {
    const snapshot = (states: string[]) => JSON.stringify({ milestones: states.map(state => ({ state, id: "private", note: "/private/path" })) });
    expect(checkpointStates(snapshot(["completed", "current", "pending"]))).toEqual(["completed", "in_progress", "pending"]);
    for (const bad of ["{", snapshot(["current", "future"]), snapshot(Array(33).fill("pending"))]) expect(checkpointStates(bad)).toBeNull();
  });

  test("an open task gets a new receipt for each interruption within one clock tick", async () => {
    const load = async () => (await reads.taskSteps(principal, { task: "t-mine" }) as { opening: string }).opening;
    const ref = store.getRun(visibleRun)!.taskRef, stamp = T0.toISOString();
    let shown = await load();
    for (const interrupt of [
      () => store.handle.prepare("INSERT INTO decision(run,urgency,state,recap,question,options,recommendation,created_at) VALUES (?,'blocking','open','','Which?','[]','a',?)").run(visibleRun, stamp),
      () => store.handle.prepare("INSERT INTO hold(task_ref,owner_kind,owner_id,reason,held_at) VALUES (?,'operator','bea','wait',?)").run(ref, stamp),
      () => store.handle.prepare("INSERT INTO run_stop(run,task_ref,requested_by,requested_via,requested_at) VALUES (?,?,'bea','web',?)").run(visibleRun, ref, stamp),
    ]) {
      interrupt();
      const next = await load();
      expect(next.split("|")[1]).not.toBe(shown.split("|")[1]);
      await reads.threadOpened!(principal, { opening: shown });
      expect(await load()).toBe(next);
      shown = next;
    }
  });

  test("task and run steering refuse secrets before saving a note or quote", async () => {
    const run = visibleRun;
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const sessionId = "b".repeat(64), csrf = "c".repeat(64), host = "127.0.0.1:49321";
    store.saveWebSession({ idHash: PersistentSessions.hash(sessionId), account: "bea", csrf, role: "approver",
      generation: store.approverGeneration("bea")!, createdAt: T0.getTime(), lastSeen: T0.getTime(), project: repo, projectRevision: 0,
      ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
    for (const fields of [
      { note: "ghp_" + "fixture42".repeat(4) },
      { note: "-----BEGIN PRIVATE KEY-----", return: "task", run: String(run), key: "draft-secret" },
      { note: "/secret TEST_KEY example", after: String(run), key: "draft-secret" },
    ]) {
      const blocked = await serverRequest(server, "/t/t-mine/steer",
        { host, origin: "http://" + host, cookie: SESSION_COOKIE + "=" + sessionId, "content-type": "application/x-www-form-urlencoded",
          accept: fields.run ? "application/json" : "text/html" },
        { method: "POST", body: new URLSearchParams({ csrf, ...fields }).toString() });
      expect(blocked.status).toBe(400);
      expect(blocked.body).toContain("That looks like it contains a password or key");
      if (fields.run) expect(JSON.parse(blocked.body)).toMatchObject({ outcome: "refused" });
      const bearer = await serverRequest(server, "/t/t-mine/steer",
        { host, authorization: "Bearer alex:" + operatorToken, "content-type": "application/x-www-form-urlencoded" },
        { method: "POST", body: new URLSearchParams(fields).toString() });
      expect(bearer.status).toBe(403);
      expect(bearer.body).toContain("That looks like it contains a password or key");
      expect(store.listSteerNotes(store.getRun(run)!.taskRef)).toEqual([]);
      expect(store.handle.prepare("SELECT 1 FROM typed_by_person LIMIT 1").get()).toBeUndefined();
    }
  });

  test("live questions and holds take one signature for the exact task, words and attempt shown", async () => {
    const actions = phoneActionsOf(server)!;
    const key = simulatedPasskey(), handle = derivePasskeyUserHandle(principal.workspaceId, "bea");
    await enrollAndUnlock(actions, principal, key, handle);
    const sign = async (params: Record<string, unknown>) => {
      const asked = await actions.approvalChallenge(principal, { verb: "flow", ...params }) as { challenge: string; freshApproved: boolean };
      expect(asked.freshApproved).toBe(false);
      return { ...params, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle), idempotencyKey: crypto.randomUUID() };
    };
    const task = "t-mine", run = visibleRun, attemptKey = attemptKeyOf(store, run)!;
    recordAgentTurn(store, { run, attemptKey, state: "busy", at: T0 });
    const question = "Keep the lock or re-enable recall?";
    ingestStatus(store, run, attemptKey, { nextOffset: 20, lines: [
      { status: "needs-decision", key: "lock", question },
    ] }, T0);
    const read = async () => await reads.taskSteps(principal, { task }, true) as { agentQuestion: { id: number; digest: string } };
    const ask = (await read()).agentQuestion;
    expect(ask).toMatchObject({ text: question, run, closed: null });
    const id = store.listNotifications("all").find(n => n.dedupeKey === `agent-question:${run}:lock`)!.id;
    const tap = () => reads.workRows(principal, { alert: String(id) });
    const target = { id, task, about: "note", target: ask.id, settled: null };
    expect(await tap()).toEqual(target);
    const params = { action: "task-reply", task, run, target: ask.id, digest: ask.digest, note: "Keep the lock." };
    expect(await refusal(() => sign({ ...params, task: "t-hidden" }))).toMatchObject({ code: "not_found" });
    expect(await refusal(() => sign({ ...params, run: hiddenRun }))).toMatchObject({ code: "changed" });
    expect(await refusal(() => sign({ ...params, note: "-----BEGIN PRIVATE KEY-----" }))).toMatchObject({ code: "secret_in_message" });
    expect(await refusal(() => sign({ ...params, note: "Keep\u202eit" }))).toMatchObject({ code: "invalid_note" });
    const signed = await sign(params);
    const act = (args: Record<string, unknown>) => actions.taskRespond(principal, args);
    expect(await refusal(() => act({ ...signed, note: "Remove it.", idempotencyKey: crypto.randomUUID() }))).toMatchObject({ code: "passkey_failed" });
    expect(agentQuestion(store, ask.id)?.closedAt).toBeNull();
    expect(await act(signed)).toEqual({ ok: true });
    expect(await act(signed)).toEqual({ ok: true });
    expect(agentQuestion(store, ask.id)?.closedHow).toBe("answered");
    expect(store.handle.prepare("SELECT note, author FROM task_steer").all()).toEqual([{ note: 'Reply to your question "lock": Keep the lock.', author: "bea" }]);
    expect(await read()).toMatchObject({ agentQuestion: null, messages: [expect.objectContaining({ receipt: "sent" })] });
    ingestStatus(store, run, attemptKey, { nextOffset: 40, lines: [
      { status: "needs-decision", key: "scope", question: "Include archives?" },
    ] }, T0);
    const next = (await read()).agentQuestion;
    expect(next.id).not.toBe(ask.id);
    expect(store.notificationById(id)?.resolvedAt).not.toBeNull();
    expect(await tap()).toEqual({ ...target, settled: "Already answered by bea." });
    store.handle.prepare("UPDATE agent_question SET answered_by='alex' WHERE id=?").run(ask.id);
    expect(await tap()).toEqual({ ...target, settled: "Already answered." });
    const batch = `agent-question:${run}:~${next.id}`;
    store.enqueueNotification({ kind: "agent-question", dedupeKey: batch, source: { run }, pushClass: "attention", subject: "", body: "" }, T0);
    const batchId = store.listNotifications("all").find(n => n.dedupeKey === batch)!.id;
    const tapBatch = () => reads.workRows(principal, { alert: String(batchId) });
    const waiting = { ...target, id: batchId, target: next.id };
    expect(await tapBatch()).toEqual(waiting);
    const late = await sign({ ...params, target: next.id, digest: next.digest });
    closeRunQuestions(store, run, T0);
    expect(await tapBatch()).toEqual({ ...waiting, settled: "Closed without an answer." });
    expect(await refusal(() => act(late))).toMatchObject({ code: "changed" });
    expect((await read()).agentQuestion).toMatchObject({ id: next.id, closed: expect.any(String) });
    place("waiting", repo);
    place("cancelled", repo);
    expect(store.addEdge("waiting", "cancelled").ok).toBe(true);
    store.setTaskState("cancelled", "cancelled", T0);
    expect(await reads.taskSteps(principal, { task: "waiting" }, true)).not.toHaveProperty("recovery");
    const ref = place("t-held", repo);
    const earlier = place("t-mixed", repo);
    store.holdOwned({ taskRef: earlier, ownerKind: "backoff", ownerId: `launch:${earlier}`, reason: "Launch stopped.", until: null }, T0);
    store.hold(earlier, "Pause", null, T0);
    const operator = store.activeHolds(earlier, T0).find(row => row.ownerKind === "operator")!;
    expect(await reads.taskSteps(principal, { task: "t-mixed" }, true)).toMatchObject({
      held: { id: operator.id }, releasable: { id: operator.id, reason: "Pause\nLaunch stopped." },
    });
    loadOrCreateCompanionHostKeys(store.handle, T0);
    for (const [kind, recovery] of [["storage", "storage"], ["quota", "quota"], ["rule-off", "rule"], ["stale", "approval"]]) {
      const task = "t-blocked-" + kind, taskRef = place(task, repo);
      store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: `${kind}:${taskRef}`, reason: "Wait", until: new Date("2100-01-01T00:00:00Z") }, T0);
      expect(await reads.taskSteps(principal, { task }, true)).toMatchObject({ holdReason: recovery, releasable: null });
    }
    expect(await refusal(() => sign({ action: "check-stop", task, target: hiddenRun, digest: "other" })))
      .toEqual({ code: "changed", message: "This task changed. Review it again." });
    store.hold(ref, "Waiting for confirmation", null, T0);
    const held = await reads.taskSteps(principal, { task: "t-held" }, true) as { releasable: { id: number; digest: string } };
    expect(held).toMatchObject({ scopedHolds: true });
    expect(await refusal(() => sign({ action: "check-stop", task: "t-held", target: held.releasable.id, digest: held.releasable.digest })))
      .toEqual({ code: "changed", message: "This task changed. Review it again." });
    const release = await sign({ action: "release-hold", task: "t-held", target: held.releasable.id, digest: held.releasable.digest });
    store.holdOwned({ taskRef: ref, ownerKind: "backoff", ownerId: `launch:${ref}`, reason: "Launch stopped.", until: null }, T0);
    expect(await refusal(() => act(release))).toMatchObject({ code: "changed" });
    const both = await reads.taskSteps(principal, { task: "t-held" }, true) as typeof held;
    expect(both.releasable).toMatchObject({ reason: "Waiting for confirmation\nLaunch stopped." });
    const fresh = await sign({ action: "release-hold", task: "t-held", target: both.releasable.id, digest: both.releasable.digest });
    const session = { ...fresh, assertion: { useFreshSession: true } };
    expect(await refusal(() => act({ ...session, idempotencyKey: crypto.randomUUID() }))).toMatchObject({ code: "passkey_failed" });
    const open = await actions.approvalChallenge(principal, { verb: "unlock", coverage: 1 }) as { challenge: string };
    await actions.passkeyUnlock(principal, { coverage: 1, challenge: open.challenge, assertion: assertionPayload(key, open.challenge, handle) });
    expect(await act(session)).toEqual({ ok: true });
    store.hold(ref, "Wait again", null, T0);
    expect(await refusal(() => act({ ...release, idempotencyKey: crypto.randomUUID() }))).toMatchObject({ code: "changed" });
    expect(store.activeHolds(ref, T0)).toHaveLength(1);
    for (const reason of ["project-delete", "timed", "archived", "moved"]) {
      const task = "t-" + reason, taskRef = place(task, repo);
      const launch = (until: Date | null) => store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: `launch:${taskRef}`, reason: "Launch stopped.", until }, T0);
      if (reason === "timed") launch(null);
      else store.hold(taskRef, "Wait", null, T0);
      const shown = await reads.taskSteps(principal, { task }, true) as typeof held;
      const request = { action: "release-hold", task, target: shown.releasable.id, digest: shown.releasable.digest };
      const submission = await sign(request);
      if (reason === "project-delete") store.holdOwned({ taskRef, ownerKind: "operator", ownerId: `project-delete:${taskRef}`, reason, until: null }, T0);
      if (reason === "timed") launch(new Date("2100-01-01T00:00:00Z"));
      if (reason === "archived") expect(archiveTaskFamily(store, task, { by: "bea", byKind: "person", rule: null, reason }, T0).ok).toBe(true);
      if (reason === "moved") expect(moveTasksToRoadmap(store, { person: "bea", agent: null, role: "approver", createdVia: "console",
        repos: [repo], includeUnscoped: false, now: T0 }, { taskIds: [task] }).ok).toBe(true);
      const before = store.activeHolds(taskRef, T0);
      expect(await reads.taskSteps(principal, { task }, true), reason).toMatchObject({ held: null, releasable: null });
      const denied = { code: "changed", message: "This task changed. Review it again." };
      expect(await refusal(() => sign(request)), reason).toEqual(denied);
      expect(await refusal(() => act(submission)), reason).toEqual(denied);
      expect(store.activeHolds(taskRef, T0)).toEqual(before);
      if (reason === "timed") {
        store.hold(taskRef, "Pause", null, T0);
        const mixed = await reads.taskSteps(principal, { task }, true) as typeof held;
        expect(mixed.releasable).toMatchObject({ reason: "Pause" });
        expect(await act(await sign({ ...request, target: mixed.releasable.id, digest: mixed.releasable.digest }))).toEqual({ ok: true });
        expect(store.activeHolds(taskRef, T0)).toEqual(before);
      }
    }
  });

  test("checking a stop never treats the person as evidence that a build stopped", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const actions = phoneActionsOf(server)!;
    const key = simulatedPasskey(), handle = derivePasskeyUserHandle(principal.workspaceId, "bea");
    await enrollAndUnlock(actions, principal, key, handle);
    store.handle.prepare("UPDATE run SET provider_started_at=? WHERE id=?").run(T0.toISOString(), visibleRun);
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    recordStopProofBlocked(store, visibleRun, "cannot check yet", "fixture", T0);
    const task = "t-mine";
    const read = await reads.taskSteps(principal, { task }, true) as { recheck: { run: number; digest: string } };
    expect(read.recheck.run).toBe(visibleRun);
    const check = { task, action: "check-stop", target: visibleRun, digest: read.recheck.digest };
    const asked = await actions.approvalChallenge(principal, { verb: "flow", ...check }) as { challenge: string };
    const params = { ...check, challenge: asked.challenge, assertion: assertionPayload(key, asked.challenge, handle), idempotencyKey: crypto.randomUUID() };
    expect(await actions.taskRespond(principal, params)).toMatchObject({ ok: true });
    expect(store.stopQuiescenceFact(visibleRun)?.kind).toBe("unknown");
    expect(await refusal(() => actions.taskRespond(principal, { ...params, idempotencyKey: crypto.randomUUID() }))).toMatchObject({ code: "passkey_failed" });
  });

  test("task receipts require this person's exact answer or verified note on the carrying run", async () => {
    const ref = store.getRun(visibleRun)!.taskRef;
    const get = () => reads.taskSteps(principal, { task: "t-mine" });
    const stamp = T0.toISOString();
    const decision = store.handle.prepare(`INSERT INTO decision (run,urgency,state,recap,question,options,recommendation,created_at,answered_at,answered_by,answered_via,choice)
      VALUES (?,'blocking','answered','','Which total?',?,'a',?,?,'bea','phone','a')`)
      .run(visibleRun, JSON.stringify([{ id: "a", label: "Subtract refunds", consequence: "", reversible: true }]), stamp, stamp).lastInsertRowid;
    const insert = store.handle.prepare("INSERT INTO task_steer(task_ref,author,note,created_at,authorship_state) VALUES (?,?,?,?, 'verified')");
    insert.run(ref,"bea","Check the footer",stamp);
    insert.run(ref,"alex","Private note",stamp);
    expect(await get()).toMatchObject({ messages: [{ receipt: "sent", answer: true }, { receipt: "sent", text: "Check the footer" }] });
    const carrying = runOf(ref, "carrying");
    store.handle.prepare("INSERT INTO run_decision (run,decision,choice) VALUES (?,?,'a')").run(carrying,decision);
    store.handle.prepare("UPDATE task_steer SET attached_run=?,attached_at=? WHERE author='bea'").run(carrying,stamp);
    store.recordRunActivity(carrying, "message", T0);
    expect(await get()).toMatchObject({ messages: [{ receipt: "received" }, { receipt: "sent" }] });
    store.settleSteerDelivered(carrying,T0);
    expect(await get()).toMatchObject({ messages: [{ receipt: "received" }, { receipt: "received" }] });
    store.handle.prepare("UPDATE run SET outcome='built', finished_at=? WHERE id=?").run(stamp,carrying);
    expect(await get()).toMatchObject({ messages: [{ receipt: "used" }, { receipt: "used" }] });
    store.handle.prepare("UPDATE decision SET answered_by='alex' WHERE id=?").run(decision);
    expect(await get()).toMatchObject({ messages: [{ text: "Check the footer" }] });
  });

  test("a tap rechecks the recipient, project and card on the phone, desktop and web", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const mine = decisionsFlow(store, repo), other = decisionsFlow(store, hidden);
    const id = "a".repeat(64), host = "127.0.0.1:49321";
    store.saveWebSession({ idHash: PersistentSessions.hash(id), account: "bea", csrf: "b".repeat(64), role: "approver",
      generation: store.approverGeneration("bea")!, createdAt: T0.getTime(), lastSeen: T0.getTime(), project: repo, projectRevision: 0,
      ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
    const headers = { host, cookie: SESSION_COOKIE + "=" + id };
    const href = `/flows/${mine.flow}?card=${mine.cards.anyone}`;
    const theirs = `/flows/${other.flow}?card=${other.cards.anyone}`;
    for (const [link, project, recipient, allowed] of [
      [href, repo, "bea", true], [href, repo, "alex", false], [theirs, hidden, "bea", false],
      [theirs, repo, "bea", false], [`/flows/${mine.flow}?card=${other.cards.anyone}`, repo, "bea", false],
      ["https://evil.example" + href, repo, "bea", false], [href + "&next=//evil", repo, "bea", false],
    ] as const) {
      const dedupeKey = [link, project, recipient].join(":");
      store.enqueueNotification({ kind: "flow-decision", dedupeKey, link, recipient, subject: "Private", body: "Private",
        pushClass: "attention", source: { project } }, T0);
      const alert = String(store.listNotifications("all").find(n => n.dedupeKey === dedupeKey)!.id);
      const target = { id: Number(alert), place: "workflow", flow: mine.flow, card: mine.cards.anyone };
      expect(await reads.workRows(principal, { alert })).toEqual(allowed ? target : {});
      expect(JSON.parse((await serverRequest(server, "/work/rows?alert=" + alert, headers)).body)).toEqual(allowed ? { ...target, project } : {});
      expect((await serverRequest(server, "/?alert=" + alert, headers)).headers.get("location")).toBe(allowed ? href : "/");
    }
    for (const [run, recipient, allowed] of [[visibleRun, "bea", true], [visibleRun, "alex", false], [hiddenRun, "bea", false]] as const) {
      const target = Number(store.handle.prepare(`INSERT INTO decision(run,urgency,state,recap,question,options,recommendation,created_at)
        VALUES (?,'blocking','open','','Which?','[]','a',?)`).run(run, T0.toISOString()).lastInsertRowid);
      const dedupeKey = `decision:${target}`;
      store.enqueueNotification({ kind: "decision", dedupeKey, recipient, pushClass: "decision", source: { run }, subject: "", body: "" }, T0);
      const id = store.listNotifications("all").find(n => n.dedupeKey === dedupeKey)!.id;
      const tap = () => reads.workRows(principal, { alert: String(id) });
      const expected = { id, target, task: "t-mine", about: "question", settled: null };
      expect(await tap()).toEqual(allowed ? expected : {});
      expect(JSON.parse((await serverRequest(server, "/work/rows?alert=" + id, headers)).body)).toEqual({});
      expect((await serverRequest(server, "/?alert=" + id, headers)).headers.get("location")).toBe("/");
      store.resolveEpisode(dedupeKey, T0);
      store.handle.prepare("UPDATE decision SET state='answered',answered_at=?,answered_by='alex',choice='a' WHERE id=?").run(T0.toISOString(), target);
      expect(await tap()).toEqual(allowed ? { ...expected, settled: "Already answered." } : {});
      store.handle.prepare("UPDATE decision SET choice=NULL,superseded_reason='scope-changed' WHERE id=?").run(target);
      expect(await tap()).toEqual(allowed ? { ...expected, settled: "Closed without an answer." } : {});
    }
    const alex = store.listNotifications("all").find(n => n.recipient === "alex" && n.link === href)!;
    const destination = "/?alert=" + alex.id;
    const login = (await serverRequest(server, destination, { host })).headers.get("location");
    expect(login).toBe("/login?return=" + encodeURIComponent(destination));
    expect((await serverRequest(server, login!, { host })).body).toContain(`name="return" value="${destination}"`);
    const signedIn = await serverRequest(server, "/login", { host, "content-type": "application/x-www-form-urlencoded" },
      { method: "POST", body: new URLSearchParams({ name: "alex", token: operatorToken, return: destination }).toString() });
    expect(signedIn.headers.get("location")).toBe(destination);
    const cookie = signedIn.headers.get("set-cookie")!.split(";")[0]!;
    expect((await serverRequest(server, destination, { host, cookie })).headers.get("location")).toBe(href);
    for (const value of ["0", "01", "1234567890123456", "1&next=//evil", "1&alert=2", "%31"]) {
      expect((await serverRequest(server, "/?alert=" + value, { host })).headers.get("location")).toBe("/login");
    }
    const list = async () => JSON.parse((await serverRequest(server, "/work/rows", { ...headers, "x-toolroll-alerts": "1" })).body).alerts;
    const alerts = await list();
    expect(alerts).toHaveLength(1);
    store.resolveEpisode([href, repo, "bea"].join(":"), T0);
    expect(await list()).toEqual([]);
    expect(await reads.workRows(principal, { alert: String(alerts[0]) })).toEqual({});
    const card = store.getFlowCard(mine.cards.pick!)!;
    for (const entry of [card.entry, card.entry + 1]) {
      const dedupeKey = `flow-choose:${card.id}:${entry}`;
      store.enqueueNotification({ kind: "flow-decision", dedupeKey, link: "/t/result", recipient: "bea", subject: "", body: "",
        pushClass: "attention", source: { project: repo } }, T0);
      const id = store.listNotifications("all").find(one => one.dedupeKey === dedupeKey)!.id;
      expect(await reads.workRows(principal, { alert: String(id) })).toEqual(entry === card.entry
        ? { id, place: "workflow", flow: mine.flow, card: card.id } : {});
    }
  });

  test("a project the account isn't admitted to answers exactly like a task or run that doesn't exist", async () => {
    const missingTask = await refusal(() => reads.taskSteps(principal, { task: "t-nowhere" }));
    expect(missingTask).toEqual({ code: "not_found", message: "No such task." });
    expect(await refusal(() => reads.taskSteps(principal, { task: "t-hidden" }))).toEqual(missingTask);
    expect(await refusal(() => reads.taskDiff(principal, { task: "t-hidden" }))).toEqual(missingTask);
    expect(await refusal(() => reads.taskApprovalRead(principal, { task: "t-hidden" }))).toEqual(missingTask);
    const missingRun = await refusal(() => reads.runWindowRead(principal, { run: "999999" }));
    expect(missingRun).toEqual({ code: "not_found", message: "No such run." });
    expect(await refusal(() => reads.runWindowRead(principal, { run: String(hiddenRun) }))).toEqual(missingRun);
    expect(reads.runWatchSubscribe!(principal, { run: String(hiddenRun) }, () => {}, () => {})).toEqual({ ok: false, code: "not_found", message: "No such run." });
    // Its own project reads fine.
    expect(await reads.taskSteps(principal, { task: "t-mine" })).toBeTruthy();
    expect(await reads.runWindowRead(principal, { run: String(visibleRun) })).toMatchObject({ session: { kind: "run", id: visibleRun } });
  });

  test("step cards carry the phone's passkey hints: protected work and release, from the project's rules", async () => {
    const plain = await reads.taskSteps(principal, { task: "t-mine" }) as { passkey: unknown };
    expect(plain.passkey).toEqual({ protectedWork: false, release: false, protectedPaths: [] });
    store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "alex", T0);
    const guarded = await reads.taskSteps(principal, { task: "t-mine" }) as { passkey: unknown };
    expect(guarded.passkey).toEqual({ protectedWork: true, release: false, protectedPaths: [] });
  });

  test("work rows are the account's own view, with spend and provider limits never sent", async () => {
    store.saveDecision({ run: visibleRun, urgency: "blocking", recap: "Receipts", question: "Send when?",
      options: [{ id: "paid", label: "After payment", consequence: "Send the receipt", reversible: true }], recommendation: "paid" }, T0);
    const rows = await reads.workRows(principal, {}) as { spend: unknown; limits: unknown; next: unknown } & Record<string, unknown>;
    expect(rows.spend).toBeNull();
    expect(rows.limits).toBeNull();
    const text = JSON.stringify(rows);
    expect(text).toContain("t-mine");
    expect(rows).toMatchObject({ rows: expect.arrayContaining([expect.objectContaining({ id: "t-mine", threadAgent: "Claude", threadRun: visibleRun, familyStamp: null })]) });
    expect(text).not.toContain("t-hidden");
    expect(text).not.toContain(hidden);
  });

  test("linked tasks reach the phone as one item, on page 1 and on the waiting task's own screen, and never name hidden work", async () => {
    for (const id of ["t-plan", "t-waits", "t-behind-hidden"]) place(id, repo);
    propose(store, { taskId: "t-plan", goal: "Lead the group", touches: ["src/a.ts"], outOfScope: null, acceptance: [], now: T0 });
    for (const [task, on] of [["t-waits", "t-plan"], ["t-behind-hidden", "t-hidden"]] as const) expect(store.addEdge(task, on)).toEqual({ ok: true });
    const page = await reads.workRows(principal, {}) as WorkRows;
    expect(page.forYou).toMatchObject({ groups: [{ id: "t-plan", waiting: { count: 1, rows: [{ id: "t-waits" }] } }], grouped: ["t-plan"] });
    expect(page.alertBadge).toBe(page.forYou!.count);
    const { opening } = await reads.taskSteps(principal, { task: "t-plan" }) as { opening: string };
    await reads.threadOpened!(principal, { opening });
    const after = await reads.workRows(principal, { view: "needs-you" }) as WorkRows;
    expect(after).toMatchObject({ alertBadge: page.alertBadge! - 1, forYou: { count: page.forYou!.count, groups: [{ id: "t-plan", seen: true }] } });
    expect(after.rows.find(row => row.id === "t-plan")).toMatchObject({ seen: true, need: page.rows.find(row => row.id === "t-plan")!.need });
    expect((await reads.taskSteps(principal, { task: "t-plan" }) as StepCards).cards?.some(card => card.key === "approve")).toBe(true);
    expect(await reads.workRows(principal, { view: "running" })).not.toHaveProperty("alertBadge");
    const waits = [{ text: "Waits for ", href: null }, { text: "Work t-plan", href: "/t/t-plan" }];
    expect(page.rows.find(row => row.id === "t-waits")).not.toHaveProperty("seen");
    expect(page.rows.find(row => row.id === "t-waits")).toMatchObject({ waitsFor: waits, detail: "Waits for Work t-plan" });
    expect(await reads.taskSteps(principal, { task: "t-waits" })).toMatchObject({ waitsFor: waits });
    expect(await reads.taskSteps(principal, { task: "t-behind-hidden" })).toMatchObject({ waitsFor: [{ text: "Waits for ", href: null }, { text: "a task in another project", href: null }] });
    expect((await reads.taskSteps(principal, { task: "t-plan" }) as StepCards).waitsFor).toBeUndefined();
    expect(JSON.stringify([page, await reads.taskSteps(principal, { task: "t-behind-hidden" })])).not.toContain("t-hidden");
  });

  test("the line, the cards and the badge count one set: linked tasks once, a ready merge until it's merged, and the badge only what's unopened", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    register(store, { name: "r", host: "test", capacity: 1, repos: [repo], now: T0, newToken: () => "tok" });
    const results = outcomeFixture(store, repo, T0, { name: "alex", token: operatorToken });
    const plan = (id: string) => propose(store, { taskId: id, goal: "Build it", touches: ["src/a.ts"], outOfScope: null, acceptance: [], now: T0 });
    // One task builds and the next one's plan can be approved already; another failed and holds up a plan of its own.
    const first = place("t-first", repo);
    for (const id of ["t-next", "t-failed", "t-held-up"]) place(id, repo);
    for (const id of ["t-first", "t-next", "t-failed", "t-held-up"]) plan(id);
    expect(approve(store, "t-first", "alex", T0, store.getScope("t-first")!.digest, operatorToken).ok).toBe(true);
    const taken = acquire(store, first, "r", { now: T0, token: "tok" });
    if (!taken.ok) throw Error(taken.reason);
    const route = store.routeAuthorityFor(first, "builder");
    if (!route?.ok) throw Error("No route");
    store.startRun({ taskRef: first, leaseId: taken.claim.leaseId, runner: "r", branch: "x", worktree: "/w", now: T0, role: "builder", route: route.stamp });
    store.setTaskState("t-failed", "failed", T0);
    for (const [task, on] of [["t-next", "t-first"], ["t-held-up", "t-failed"]] as const) expect(store.addEdge(task, on)).toEqual({ ok: true });
    const read = async () => {
      const page = await reads.workRows(principal, {}) as WorkRows, deck = decideDeckSchema.parse(await reads.decideDeck!(principal, {}));
      const cards = deck.cards.filter(card => card.source === "needs-you");
      const line = (page.forYou?.count ?? page.needsCount) + (page.readyMerges ?? 0);
      expect({ deck: deck.needsYouCount, cards: cards.length }).toEqual({ deck: line, cards: line });
      expect(page.alertBadge).toBe(phoneNeedsCount(store, "bea", T0));
      expect(page.alertBadge).toBe(cards.filter(card => !card.seen).length);
      return { line, badge: page.alertBadge!, cards };
    };
    const before = await read();
    expect(before.cards.map(card => card.taskId)).toEqual(expect.arrayContaining(["t-next", "t-failed"]));
    expect(before.cards.find(card => card.taskId === "t-next")).toMatchObject({ kind: "plan", mainChoice: { actKind: "approve-plan" } });
    expect(before.cards.map(card => card.taskId)).not.toContain("t-held-up");

    const web = phoneNeedsCount(store, "bea", T0, undefined, false), built = results.built("t-ship"), run = built.run, head = store.getRun(run)!.headRevision!;
    results.complete(built);
    const ref = store.lookupRef("t-ship")!.id, quiet = await read();
    store.savePublicationGrant({ repo, githubRepo: "ap9000/shop", remote: "origin", headPrefix: "toolroll/", base: "main", capabilities: ["push-branch", "open-pr"],
      selector: "ours", draft: false, grantedBy: "alex", merge: true, mergeMethod: "squash", mergeDeleteBranch: false }, T0);
    const pull = store.createPublicationIntent({ run, taskRef: ref, githubRepo: "ap9000/shop", remote: "origin", base: "main", head: "toolroll/t-ship", headSha: head, bodyHash: "b", draft: false }, T0);
    store.markPublicationPushed(pull, T0);
    store.markPublicationOpened(pull, 42, "https://github.com/ap9000/shop/pull/42", T0);
    store.handle.prepare("INSERT INTO pull_request_follow (publication, flow_card, revisions, created_at, updated_at) VALUES (?, NULL, 0, ?, ?)").run(pull, T0.toISOString(), T0.toISOString());
    store.recordPublicationCheckState(pull, "passing", T0);
    const ready = await read();
    expect(ready).toMatchObject({ line: quiet.line + 1, badge: quiet.badge + 1 });
    expect(ready.cards.at(-1)).toMatchObject({ kind: "merge", taskId: "t-ship", mainChoice: { digest: head, source: "main", optionId: "squash" } });
    expect(phoneNeedsCount(store, "bea", T0, undefined, false), "a browser has no card for it").toBe(web);

    // Opened on any device: off the badge, still in the line. A later check of the same commit doesn't bring it back.
    const { opening } = await reads.taskSteps(principal, { task: "t-ship" }) as StepCards;
    await reads.threadOpened!(principal, { opening });
    const opened = await read();
    expect(opened).toMatchObject({ line: ready.line, badge: quiet.badge });
    // The mark on the card is the same one: there before, gone after.
    expect(ready.cards.at(-1)).not.toHaveProperty("seen");
    expect(opened.cards.at(-1)).toMatchObject({ taskId: "t-ship", seen: true });
    store.recordPublicationCheckState(pull, "passing", new Date(T0.getTime() + 60_000));
    expect(await read()).toMatchObject({ line: ready.line, badge: quiet.badge });
    store.handle.prepare("UPDATE pull_request_follow SET merge_commit = ? WHERE publication = ?").run("c".repeat(40), pull);
    expect(await read()).toMatchObject({ line: quiet.line, badge: quiet.badge });
  });

  test("an accepted result with a failed check loses its unread mark and stays out of For you", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    register(store, { name: "r", host: "test", capacity: 1, repos: [repo], now: T0, newToken: () => "tok" });
    const ref = place("t-live", repo);
    const taken = acquire(store, ref, "r", { now: T0, token: "tok" });
    if (!taken.ok) throw Error(taken.reason);
    runOf(ref, taken.claim.leaseId);
    const results = outcomeFixture(store, repo, T0, { name: "alex", token: operatorToken });
    results.complete(results.built("t-result", { check: "failed" }));
    const all = () => reads.workRows(principal, { view: "all" }) as Promise<WorkRows>;
    const page = await all();
    const running = page.rows.find(row => row.id === "t-live");
    expect(running).toMatchObject({ rank: 1 });
    expect(running).not.toHaveProperty("seen");
    expect(page.rows.find(row => row.id === "t-result")).toMatchObject({ rank: 3, check: "failed", seen: false });
    expect((await reads.workRows(principal, { view: "needs-you" }) as WorkRows).rows.map(row => row.id)).not.toContain("t-result");
    const { opening } = await reads.taskSteps(principal, { task: "t-result" }) as StepCards;
    await reads.threadOpened!(principal, { opening });
    const after = await all();
    expect(after.rows.find(row => row.id === "t-result")).not.toHaveProperty("seen");
    expect(after.alertBadge).toBe(page.alertBadge);
  });

  test("a question beyond the first page clears the badge and only a new alert for this reader brings it back", async () => {
    store.transact(() => {
      for (let i = 0; i < 45; i++) place("ask-" + i, repo);
      store.handle.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<500)
        INSERT INTO thread_read SELECT 'alerts:task:past-'||i,'bea','0:0:0:|0','2026-01-01','2026-01-01' FROM ids`);
    });
    const first = () => reads.workRows(principal, { view: "needs-you" }) as Promise<WorkRows>;
    const page = await first();
    expect(page.rows).toHaveLength(40);
    const tail = () => reads.workRows(principal, { view: "needs-you", cursor: page.next }) as Promise<WorkRows>;
    const task = (await tail()).rows[0]!.id;
    const detail = () => reads.taskSteps(principal, { task }) as Promise<StepCards>;
    const { opening } = await detail();
    await reads.threadOpened!(principal, { opening });
    const check = async (seen: boolean) => {
      expect((await first()).alertBadge).toBe(page.alertBadge! - Number(seen));
      expect((await tail()).rows[0]).toMatchObject({ id: task, seen });
    };
    await check(true);
    const notify = (recipient: string) => store.enqueueNotification({ dedupeKey: "question:" + recipient, recipient,
      source: { taskRef: store.lookupRef(task)!.id }, kind: "task-ask", subject: "Which date?", body: "" }, T0);
    notify("alex");
    await check(true);
    expect((await detail()).opening).toBe(opening);
    notify("bea");
    await check(false);
    expect((await detail()).opening).not.toBe(opening);
  });

  test("a finished task in a project this account can't see holds nothing up, and is never named; one still to land does, unnamed", async () => {
    for (const id of ["t-plan", "t-both", "t-landing"]) place(id, repo);
    for (const [id, title] of [["t-gone", "Quiet merger"], ["t-unlanded", "Quiet layoffs"]] as const) {
      place(id, hidden);
      store.handle.prepare("UPDATE task SET title = ?, state = 'done' WHERE id = ?").run(title, id);
    }
    for (const [task, on, options] of [["t-both", "t-plan", {}], ["t-both", "t-gone", {}], ["t-landing", "t-unlanded", { untilLanded: true }]] as const) expect(store.addEdge(task, on, options)).toEqual({ ok: true });
    const both = await reads.taskSteps(principal, { task: "t-both" }), landing = await reads.taskSteps(principal, { task: "t-landing" });
    expect(both).toMatchObject({ waitsFor: [{ text: "Waits for ", href: null }, { text: "Work t-plan", href: "/t/t-plan" }] });
    expect(landing).toMatchObject({ waitsFor: [{ text: "Waits for ", href: null }, { text: "a task in another project", href: null }] });
    const sent = JSON.stringify([both, landing, await reads.workRows(principal, {}), await reads.workRows(principal, { view: "queued" })]);
    for (const secret of ["t-gone", "Quiet merger", "t-unlanded", "Quiet layoffs", hidden]) expect(sent).not.toContain(secret);
  });

  test("standing is proved before and after a read: a phone retired while the read runs gets standing_revoked", async () => {
    const getRun = store.getRun.bind(store);
    vi.spyOn(store, "getRun").mockImplementationOnce(id => { revokePairedDeviceRecord(store.handle, "dev_bea", new Date(), "removed"); return getRun(id); });
    expect(await refusal(() => reads.runWindowRead(principal, { run: String(visibleRun) }))).toEqual({ code: "standing_revoked", message: "This iPhone is no longer paired." });
    // And before: nothing is read at all.
    expect(await refusal(() => reads.whatsNew!(principal, {}))).toMatchObject({ code: "standing_revoked" });
    expect(await refusal(() => reads.workRows(principal, {}))).toMatchObject({ code: "standing_revoked" });
    expect(await refusal(() => reads.deviceHello(principal))).toMatchObject({ code: "standing_revoked" });
  });

  test("a watch whose account loses the project mid-stream ends as denied and emits nothing more", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const emitted: Buffer[] = [];
    const ends: (string | undefined)[] = [];
    const sub = reads.runWatchSubscribe!(principal, { run: String(visibleRun) }, record => emitted.push(record), reason => ends.push(reason ?? "done"));
    expect(sub.ok).toBe(true);
    await Promise.resolve(); // the first tick (queued as a microtask) finds the run in view and still running
    expect(ends).toEqual([]);
    // The project leaves the account's list without the derived revocation (the read must catch it on its own).
    store.handle.prepare("UPDATE approver SET projects_json = ? WHERE name = 'bea'").run(JSON.stringify([hidden]));
    vi.advanceTimersByTime(2_000);
    expect(ends).toEqual(["denied"]);
    const after = emitted.length;
    vi.advanceTimersByTime(10_000);
    expect(emitted.length).toBe(after);
    expect(ends).toEqual(["denied"]);
  });

  test("the evidence for a decision stays within the card and the reader's project, even with a capped patch", async () => {
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", T0);
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    const secret = ["AKIA", "Q7ZC4M2XWB9KT3LP"].join("");
    const file = (path: string, changes: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${changes}\n`;
    const patch = file("a.test.ts", "+test") + file("generated/a.ts", "+generated")
      + "diff --git a/image.png b/image.png\nBinary files a/image.png and b/image.png differ\n"
      + file("src/login.ts", `-ghp_${"a".repeat(36)}\n+token = ${secret}\n+${"界".repeat(500)}`)
      + file("src/main.ts", "+main") + file("src/user.ts", "+user\n".repeat(60).trimEnd())
      + Array.from({ length: 10 }, (_, i) => file(`src/${i}.ts`, "+more")).join("")
      + file("src/huge.ts", "+long line\n".repeat(30_000));
    const head = "c".repeat(40);
    for (const [task, run] of [["t-mine", visibleRun], ["t-hidden", hiddenRun]] as const) {
      const scope = propose(store, { taskId: task, goal: "Fix login", touches: ["src/login.ts"],
        acceptance: [{ id: "c1", statement: "Login works", how: null, evidence: ["manual-review"] }], now: T0 });
      expect(store.sealScopeApproval(task, "alex", T0)).toBe(true);
      store.stampRun(run, { scopeDigest: scope.digest, baseRevision: "a".repeat(40) });
      store.recordOutcomeFacts(run, { headRevision: head, handoff: "Login works." });
      store.finishRun(run, { outcome: "built", committed: true, now: T0 });
      store.setTaskState(task, "done", T0);
      storeEvidence(store, evidenceRoot, run, "terminal-diff", "diff.patch", Buffer.from(task === "t-mine" ? patch : file("private.ts", "+private")), "git diff (exit 0)", T0);
    }
    const params = { task: "t-mine", run: String(visibleRun) };
    const result = async () => (await reads.taskResult!(principal, params) as { evidence: ResultEvidenceSummary }).evidence;
    const withheld = { files: [], hunks: [], patchTruncated: false, problem: expect.any(String) };
    expect.soft(await result()).toMatchObject(withheld);
    const paths = [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map(match => match[1]);
    const whole = parseNumstat([...paths, "past-the-cap.ts"].map(path => "2\t1\t" + path + "\0").join(""), "b".repeat(40), head);
    const stat = storeEvidence(store, evidenceRoot, visibleRun, "diff-stat", "stat.json", budgetedStatJson(whole), "git diff --numstat (exit 0)", T0);
    const summary = await result();
    expect.soft(summary).toMatchObject({ task: params.task, run: visibleRun, commit: head, screenshots: [], patchTruncated: true, omittedFiles: 8 });
    expect.soft(summary).toMatchObject({ checks: { status: "not-run", rows: [{ result: "No check recorded" }] } });
    expect(summary.receipt).toBe((await reads.taskSteps(principal, params) as StepCards).review?.receipt);
    expect(summary.files).toHaveLength(10);
    expect(summary.files[0]).toMatchObject({ path: "image.png", binary: true, hunks: 0 });
    expect(summary.files[1]).toMatchObject({ path: "src/login.ts", additions: 2, deletions: 1 });
    expect(summary.hunks.map(h => h.file)).toEqual([3, 4, 5]);
    expect(summary.hunks.flatMap(h => h.lines)).toHaveLength(40);
    expect(summary.omittedHunks).toBe(13);
    expect(summary.omittedLines).toBeGreaterThan(4000);
    expect(summary.shortenedLines).toBe(1);
    expect(summary.hunks[0]!.lines.at(-1)).toMatch(/…$/);
    expect(JSON.stringify(summary)).not.toContain(secret);
    expect(summary.hunks[0]!.lines[0]).toMatch(/^-\[redacted/);
    expect(summary.hunks[0]!.lines[1]).toMatch(/^\+\[redacted/);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThan(16 * 1024);
    // The file list stays cheap: only the result and its decision card carry this (wire budgets).
    expect(await reads.taskDiff(principal, params)).not.toHaveProperty("evidence");
    const deck = await reads.decideDeck!(principal, {}) as { cards: { taskId: string; evidence?: ResultEvidenceSummary }[] };
    expect(deck.cards.find(one => one.taskId === params.task)?.evidence).toEqual(summary);
    expect(JSON.stringify(deck)).not.toContain("private.ts");
    for (const read of [reads.taskResult!, reads.taskDiff]) {
      await expect(read(principal, { task: "t-hidden" })).rejects.toMatchObject({ code: "not_found" });
      await expect(read(principal, { task: params.task, run: String(hiddenRun) })).rejects.toMatchObject({ code: "not_found" });
    }

    const id = "b".repeat(64);
    store.saveWebSession({ idHash: PersistentSessions.hash(id), account: "bea", csrf: "c".repeat(64), role: "approver",
      generation: store.approverGeneration("bea")!, createdAt: T0.getTime(), lastSeen: T0.getTime(), project: repo, projectRevision: 0,
      ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
    const get = async (path: string) => {
      const response = await serverRequest(server, path, { host: "127.0.0.1:49321", cookie: SESSION_COOKIE + "=" + id, accept: "application/json" });
      expect(response.status).toBe(200);
      return JSON.parse(response.body);
    };
    const card = decideDeckSchema.parse(await get("/engine/decide/deck")).cards.find(one => one.taskId === params.task)!;
    expect(card.evidence).toEqual(summary);
    expect(JSON.stringify(await get("/engine/chat/tray"))).not.toContain("src/login.ts");
    expect(card.mainChoice).toMatchObject({ runId: summary.run, digest: summary.receipt });
    expect(taskResultSchema.parse(await get("/t/t-mine/result")).evidence).toEqual(summary);
    expect(await get("/t/t-mine/diff")).not.toHaveProperty("evidence");
    store.recordAction({ at: T0.toISOString(), actor: "system", repo, taskId: params.task, runId: visibleRun,
      action: RUN_LEVEL_ACTION, outcome: "off", source: "work", detail: "Checks off" });
    expect(await result()).toMatchObject({ checks: { status: "not-run", level: "off", skipped: true } });

    const shot = (name: string) => storeEvidence(store, evidenceRoot, visibleRun, "screenshot", name + ".png",
      png(1, name === "extra" ? 2 * 1024 * 1024 : 500), `agent-claimed screenshot at evidence/${name}.png (validated png)`, T0);
    const main = shot("extra");
    expect((await result()).screenshots).toEqual([{ artifact: main, side: "main", caption: "evidence/extra.png" }]);
    const before = shot("login-before"), after = shot("login-after");
    expect(await result()).toMatchObject({ screenshots: [
      { artifact: before, side: "before" }, { artifact: after, side: "after" },
    ], omittedScreenshots: 1 });
    const review = assignmentOf(store, params.task, T0, { principal: "operator", repos: [repo] }, evidenceRoot);
    const run = store.getRun(visibleRun)!;
    const read = () => resultEvidenceOf(store, evidenceRoot, run, review, T0);
    const warm = read();
    const db = store.handle, prepare = db.prepare.bind(db);
    let scans = 0;
    db.prepare = sql => {
      if (/FROM repair_chain WHERE draft_task/i.test(sql)) scans++;
      return prepare(sql);
    };
    const hashes = verifiedBytesForTests().hashed;
    try { expect(read()).toEqual(warm); } finally { db.prepare = prepare; }
    expect.soft(scans).toBe(0);
    expect.soft(verifiedBytesForTests().hashed - hashes).toBe(0);
    const path = join(evidenceRoot, store.getArtifact(stat)!.key);
    appendFileSync(path, "changed");
    expect.soft(await result()).toMatchObject(withheld);
    writeFileSync(path, budgetedStatJson(whole));
    const patchFile = store.artifactsFor(visibleRun).find(a => a.kind === "terminal-diff")!;
    for (const artifact of [patchFile, store.getArtifact(after)!]) appendFileSync(join(evidenceRoot, artifact.key), "changed");
    expect(await result()).toMatchObject({ files: [], hunks: [], problem: expect.any(String), unavailableScreens: 1,
      screenshots: [{ artifact: main, side: "main" }] });
  });

  test("a result's diff for the phone: parts, the terms it was read against, and no terminal key hints", async () => {
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    const patch = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -40,2 +40,2 @@\n-old\n+new" + "🟢".repeat(30_000) + "end\n same\n";
    storeEvidence(store, evidenceRoot, visibleRun, "terminal-diff", "diff.patch", Buffer.from(patch), "git diff (exit 0)", T0, { captureStatus: "ok" });
    const list = await reads.taskDiff(principal, { task: "t-mine" }) as { run: number; source: string; current: boolean };
    expect(list).toMatchObject({ run: visibleRun, source: "none", current: true });
    expect(await reads.taskDiff(principal, { task: "t-mine", run: String(visibleRun), file: 0, part: 0 })).toMatchObject({ part: 0, parts: 1, continues: false });
    expect(await refusal(() => reads.taskDiff(principal, { task: "t-mine", run: String(visibleRun), file: 0, part: 1 }))).toMatchObject({ code: "not_found" });
    expect(await refusal(() => reads.taskDiff(principal, { task: "t-mine", run: String(visibleRun), file: 0, part: 0, from: 1, count: 5 }))).toMatchObject({ code: "invalid_params" });
    const params = { task: "t-mine", run: String(visibleRun), file: 0 };
    let text = "", cursor: string | null = "";
    do {
      const page = await reads.taskDiff(principal, { ...params, cursor }) as { text: string; next: string | null };
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(192 * 1024);
      expect(page.text.length).toBeGreaterThan(0);
      text += page.text;
      cursor = page.next;
    } while (cursor !== null && text.length <= patch.length);
    expect(text).toBe(patch.trimEnd());
    const all = await reads.taskDiff(principal, { task: params.task, run: params.run, cursor: "" }) as { next: string };
    expect(await refusal(() => reads.taskDiff(principal, { ...params, cursor: all.next }))).toMatchObject({ code: "invalid_cursor" });
    expect(await refusal(() => reads.taskDiff(principal, { ...params, cursor: "stale:42" }))).toMatchObject({ code: "invalid_cursor" });
    expect(await refusal(() => reads.taskDiff(principal, { ...params, task: "t-hidden", cursor: "" }))).toMatchObject({ code: "not_found" });
    // The run's commit can't be read here: the phone is told where to look, never which key to press.
    const context = await reads.taskDiff(principal, { task: "t-mine", run: String(visibleRun), file: 0, from: 1, count: 5 }) as { problem: string | null };
    expect(context.problem).toMatch(/Open the full result to see the rest\.$/);
    expect(context.problem).not.toMatch(/press/i);
  });

  test("lines between hunks, read at the result's commit: the shape the phone decodes (fixture), and never past a frame", async () => {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: repo, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" } }).trim();
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src/unused.ts"), "export const rate = 1;");
    const total = (second: string) => ["export function total(items) {", second, "}", "", "export function tax(items) {", "  return sum(items) * 0.2;", "}", ""].join("\n");
    // Control characters JSON-escape to six bytes each: sent as they are, 100 lines of 2,000 would make 1.2 MB.
    const wide = (last: string) => [...Array.from({ length: 99 }, () => "\u0001".repeat(2_000)), last, ""].join("\n");
    writeFileSync(join(repo, "src/total.ts"), total("  return sum(items);"));
    writeFileSync(join(repo, "src/wide.txt"), wide("before"));
    git("add", "."); git("commit", "-q", "-m", "base");
    const base = git("rev-parse", "HEAD");
    rmSync(join(repo, "src/unused.ts"));
    writeFileSync(join(repo, "src/total.ts"), total("  return sum(items) + tax(items);"));
    writeFileSync(join(repo, "src/wide.txt"), wide("after"));
    git("add", "."); git("commit", "-q", "-m", "head");
    const head = git("rev-parse", "HEAD");
    const task = "t-mine";
    for (const phase of ["build", "plan", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "ops", T0);
    propose(store, { taskId: task, goal: "Update totals", touches: ["src/"], acceptance: [{ id: "c1", statement: "Add tax", how: null, evidence: ["manual-review"] }], now: T0 });
    const digest = store.getScope(task)!.digest;
    expect(approve(store, task, "alex", T0, digest, operatorToken)).toMatchObject({ ok: true });
    store.stampRun(visibleRun, { scopeDigest: digest });
    store.recordOutcomeFacts(visibleRun, { headRevision: head });
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    store.setTaskState(task, "done", T0);
    const step = async () => (await reads.taskSteps(principal, { task }, true) as { resultAsk: { act: string } }).resultAsk;
    expect(await step()).toMatchObject({ act: "accept", label: "Accept result" });
    const findingIds: number[] = [];
    for (const by of ["bea", "alex"]) {
      const sent = sendFinding(store, { taskId: task, source: "person", by, summary: "Check " + by, revision: base, file: "src/unused.ts", line: 1 }, T0);
      if (!sent.ok) throw Error(sent.message);
      findingIds.push(sent.id);
      expect(escalateFindingToPerson(store, sent.id, by, "Check totals.", T0).ok).toBe(true);
      const one = { ...getFinding(store, sent.id)!, file: "src/total.ts", line: 2 };
      expect(changedReference(store, one, repo, head)).toContain("changed");
      expect(changedReference(store, { ...one, excerpt: "return sum(items);" }, repo, head)).toContain("quoted lines changed");
      expect(changedReference(store, { ...one, line: 1 }, repo, head)).toBeUndefined();
      expect(changedReference(store, one, repo, "d".repeat(40))).toBeUndefined();
    }
    const steps = await reads.taskSteps(principal, { task }, true);
    expect(steps).toMatchObject({ earlier: findingIds, review: { run: visibleRun }, recovery: { run: visibleRun, head, digest },
      resultAsk: { act: "decide", label: "Decide", sentence: expect.stringContaining("decide"), changed: expect.stringContaining("gone") },
      // Bea decides Bea's own. A teammate's is there to read, and asks nothing of Bea.
      findings: [{ id: findingIds[0], summary: "Check bea", state: "with-person" }, { id: findingIds[1], summary: "Check alex", state: "open" }] });
    storeEvidence(store, evidenceRoot, visibleRun, "terminal-diff", "diff.patch", Buffer.from(git("diff", "-U1", base, head) + "\n"), "git diff (exit 0)", T0, { captureStatus: "ok" });
    storeEvidence(store, evidenceRoot, visibleRun, "diff-stat", "stat.json", budgetedStatJson(parseNumstat(execFileSync("git", ["diff", "--numstat", "-z", base, head], { cwd: repo, encoding: "utf8" }), base, head)), "git diff --numstat (exit 0)", T0, { captureStatus: "ok" });
    const files = (await reads.taskDiff(principal, { task: "t-mine" }) as { files: Array<{ file: number; path: string }> }).files;
    const fileOf = (path: string) => files.find(one => one.path === path)!.file;

    // The phone's Swift decoder reads this same file (CompanionWorkTests): the handler's own answer, with its ids fixed.
    const context = await reads.taskDiff(principal, { task: "t-mine", run: String(visibleRun), file: fileOf("src/total.ts"), from: 4, count: 3 }) as Record<string, unknown>;
    const fixture = join(import.meta.dirname, "../../test/fixtures/companion-work-context.json");
    const shown = { ...context, task: "t-mine", run: 2 };
    if (process.env["TOOLROLL_WRITE_FIXTURES"] === "1") writeFileSync(fixture, `${JSON.stringify(shown, null, 2)}\n`);
    expect(shown).toEqual(JSON.parse(readFileSync(fixture, "utf8")));
    expect(context["lines"]).toEqual([{ newLine: 4, text: "" }, { newLine: 5, text: "export function tax(items) {" }, { newLine: 6, text: "  return sum(items) * 0.2;" }]);

    // An answer never passes a frame: whole lines that fit, from the first asked, with the file's length.
    const big = await reads.taskDiff(principal, { task: "t-mine", run: String(visibleRun), file: fileOf("src/wide.txt"), from: 1, count: 100 }) as { lines: Array<{ newLine: number }>; lineCount: number };
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: big }), "utf8")).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES);
    expect(big.lineCount).toBe(100);
    // Control characters can disguise code, so none is sent and every line fits.
    expect(big.lines.map(one => one.newLine)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    expect(JSON.stringify(big.lines)).not.toContain("\\u0001");
    const cut = boundedContext({ lineCount: 100, lines: Array.from({ length: 100 }, (_, index) => ({ newLine: index + 1, text: "\u0001".repeat(2_000) })) });
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: cut }), "utf8")).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES);
    expect(cut.lineCount).toBe(100);
    expect(cut.lines.length).toBeGreaterThan(0);
    expect(cut.lines.length).toBeLessThan(100);
    expect(cut.lines.map(one => one.newLine)).toEqual(Array.from({ length: cut.lines.length }, (_, index) => index + 1));
  });

  test("a result's evidence for the phone: both screenshots, the failed check's command, exit and failing line; only that run's screenshots are served", async () => {
    const before = png(1, 300_000), after = png(2, 400);
    const shotOf = (run: number, name: string, bytes: Buffer) => storeEvidence(store, evidenceRoot, run, "screenshot", `${name}.png`, bytes, `agent-claimed screenshot at evidence/${name}.png (validated png)`, T0);
    const beforeId = shotOf(visibleRun, "before", before), afterId = shotOf(visibleRun, "after", after);
    const log = ["$ npm test", "--- stdout ---", ...Array.from({ length: 40 }, (_, n) => `ok ${n + 1} totals`), "--- stderr ---",
      "FAIL src/totals.test.ts > rounds half up", "AssertionError: expected 10.04 to be 10.05", "(exit 1)", ""].join("\n");
    const logId = storeEvidence(store, evidenceRoot, visibleRun, "check-log", "check.log", Buffer.from(log), "npm test (exit 1)", T0, { captureStatus: "failed" });
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });

    const result = await reads.taskResult!(principal, { task: "t-mine" }) as {
      run: number; screenshots: Array<{ artifact: number; caption: string; mime: string; size: number }>;
      beforeAfter: Array<Record<"before" | "after", { shot: { artifact: number } }>>;
      checks: { status: string; exitCode: number; command: string; failingLine: number; lines: Array<{ line: number; text: string }>; cut: boolean };
    };
    expect(result.run).toBe(visibleRun);
    expect(result).toMatchObject({ revision: null, proof: [{ artifact: logId, result: expect.stringMatching(/unavailable/i) }], outputArtifact: logId });
    expect(result.screenshots).toEqual([
      { artifact: beforeId, caption: "evidence/before.png", path: "evidence/before.png", mime: "image/png", size: before.length },
      { artifact: afterId, caption: "evidence/after.png", path: "evidence/after.png", mime: "image/png", size: after.length },
    ]);
    expect(result.checks).toMatchObject({ status: "failed", exitCode: 1, command: "npm test", cut: true });
    expect(result.checks.lines.at(-1)).toEqual({ line: result.checks.failingLine, text: "AssertionError: expected 10.04 to be 10.05" });
    expect(result.checks.lines.length).toBeLessThanOrEqual(30);
    const cursor = { task: "t-mine", run: String(visibleRun), beforeLine: result.checks.lines[0]!.line, outputArtifact: logId };
    const page = await reads.taskResult!(principal, cursor) as { lines: { line: number }[] };
    expect(page.lines.map(row => row.line)).toEqual(Array.from({ length: cursor.beforeLine - 1 }, (_, n) => n + 1));
    await expect(reads.taskResult!(principal, { ...cursor, outputArtifact: afterId })).rejects.toThrow(/check changed/);
    expect(result.checks.lines.map(one => one.text)).toContain("FAIL src/totals.test.ts > rounds half up");
    // The phone's Swift decoder reads this same answer (CompanionResultEvidenceTests), with its ids fixed.
    const fixture = join(import.meta.dirname, "../../test/fixtures/companion-work-result.json");
    const fixed = (side: { shot: { artifact: number } }) => ({ run: 2, shot: { ...side.shot, artifact: side.shot.artifact === beforeId ? 11 : 12 } });
    const shown = { ...result, task: "t-mine", run: 2, screenshots: result.screenshots.map((one, index) => ({ ...one, artifact: 11 + index })),
      beforeAfter: result.beforeAfter.map(one => ({ ...one, before: fixed(one.before), after: fixed(one.after) })) };
    if (process.env["TOOLROLL_WRITE_FIXTURES"] === "1") writeFileSync(fixture, `${JSON.stringify(shown, null, 2)}\n`);
    expect(shown).toEqual(JSON.parse(readFileSync(fixture, "utf8")));

    // The larger screenshot in pieces joins back to its stored bytes, and every piece fits the unary frame.
    const hashed = verifiedBytesForTests().hashed;
    const pieces: Buffer[] = [];
    for (let offset = 0; ;) {
      const piece = await reads.taskResultImage!(principal, { task: "t-mine", run: String(visibleRun), artifact: beforeId, offset }) as { data: string; length: number; total: number; digest: string };
      expect(Buffer.byteLength(JSON.stringify({ ok: true, result: piece }), "utf8")).toBeLessThan(MAX_LOGICAL_UNARY_RESPONSE_BYTES);
      pieces.push(Buffer.from(piece.data, "base64"));
      offset += piece.length;
      if (offset >= piece.total) { expect(piece.digest).toBe(createHash("sha256").update(before).digest("hex")); break; }
    }
    expect(pieces.length).toBeGreaterThan(1);
    expect(Buffer.concat(pieces).equals(before)).toBe(true);
    expect(verifiedBytesForTests().hashed - hashed).toBe(1);
    const params = { task: "t-mine", run: String(visibleRun), artifact: beforeId };
    const path = join(evidenceRoot, store.artifactForRun(visibleRun, beforeId)!.key);
    writeFileSync(path, png(3, 300_000));
    for (const fields of [{ offset: 256 * 1024 }, { thumbnail: true }]) {
      expect(await refusal(() => reads.taskResultImage!(principal, { ...params, ...fields }))).toMatchObject({ code: "not_found" });
    }
    const sample = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    const artifact = shotOf(visibleRun, "small", sample);
    const thumb = await reads.taskResultImage!(principal, { ...params, artifact, thumbnail: true }) as { data: string; digest: string };
    expect(thumb.digest).toBe(createHash("sha256").update(Buffer.from(thumb.data, "base64")).digest("hex"));
    expect(await reads.taskResultImage!(principal, { ...params, artifact })).toMatchObject({ data: sample.toString("base64") });

    // Another run's screenshot, a non-screenshot artifact of this run, and an unseen task all read as missing.
    const otherRun = runOf(place("t-other", repo), "c");
    const otherShot = shotOf(otherRun, "elsewhere", png(3, 100));
    const hiddenShot = shotOf(hiddenRun, "hidden", png(4, 100));
    const missing = { code: "not_found", message: "No such screenshot." };
    expect(await refusal(() => reads.taskResultImage!(principal, { task: "t-mine", run: String(visibleRun), artifact: otherShot }))).toEqual(missing);
    expect(await refusal(() => reads.taskResultImage!(principal, { task: "t-mine", run: String(visibleRun), artifact: logId }))).toEqual(missing);
    expect(await refusal(() => reads.taskResultImage!(principal, { task: "t-mine", run: String(visibleRun), artifact: hiddenShot }))).toEqual(missing);
    const noTask = { code: "not_found", message: "No such task." };
    expect(await refusal(() => reads.taskResultImage!(principal, { task: "t-hidden", run: String(hiddenRun), artifact: hiddenShot }))).toEqual(noTask);
    expect(await refusal(() => reads.taskResult!(principal, { task: "t-hidden" }))).toEqual(noTask);
    expect(await refusal(() => reads.taskResult!(principal, { task: "t-nowhere" }))).toEqual(noTask);
    expect(await refusal(() => reads.taskResult!(principal, { task: "t-mine", run: String(hiddenRun) }))).toMatchObject({ code: "not_found" });
  });

  test("a result's before and after: the failed build beside the newest one, then what the build captured itself, only from runs in view", async () => {
    store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, new Date(T0.getTime() - 60_000));
    const task = store.getRun(visibleRun)!.taskRef;
    const checked = (run: number, head: string, exitCode: number, shots: string[]): number[] => {
      store.recordOutcomeFacts(run, { headRevision: head.repeat(40) });
      storeEvidence(store, evidenceRoot, run, "check-log", "check.log", Buffer.from(`$ npm test\n(exit ${exitCode})`), "npm test", T0, { captureStatus: "ok" });
      sealVerificationReceipt(store, evidenceRoot, run, head.repeat(40), store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode }, T0);
      store.finishRun(run, { outcome: "built", committed: true, now: T0 });
      return shots.map((name, index) => storeEvidence(store, evidenceRoot, run, "screenshot", `${name}.png`, png(index + run, 100), `agent-claimed screenshot at evidence/${name}.png (validated png)`, T0));
    };
    type Read = { screenshots: unknown[]; beforeAfter?: Array<{ before: { run: number; shot: { artifact: number } } | null; after: { run: number; shot: { artifact: number } } | null; reading: string | null; words: string | null }> };
    const read = async (run: number) => ((await reads.taskResult!(principal, { task: "t-mine", run: String(run) })) as Read).beforeAfter
      ?.map(one => [one.before && [one.before.run, one.before.shot.artifact], one.after && [one.after.run, one.after.shot.artifact], one.reading]);

    const [cart, list] = checked(visibleRun, "a", 1, ["cart", "list"]);
    expect(saveEvidencePair(store, evidenceRoot, { taskId: "t-mine", runId: visibleRun, by: "alex" }, T0)).toMatchObject({ ok: true });
    // One side only: the field is left out, and the phone keeps its row of screenshots.
    expect(await read(visibleRun)).toBeUndefined();

    // The second build fails too. Its screens match by file, not by order, and its own "before" isn't what it looks like now.
    const second = runOf(task, "second");
    const [listAgain, menuBefore, menuAfter] = checked(second, "b", 1, ["list", "menu-before", "menu-after"]);
    expect(await read(second)).toEqual([
      [[visibleRun, list], [second, listAgain], "still-failing"],
      [[second, menuBefore], [second, menuAfter], null],
    ]);
    const words = ((await reads.taskResult!(principal, { task: "t-mine", run: String(second) })) as Read).beforeAfter!.map(one => one.words);
    expect(words).toEqual([expect.stringMatching(/still fails/), null]);
    // Each side's bytes come from its own run, through the route's own checks.
    expect(await reads.taskResultImage!(principal, { task: "t-mine", run: String(visibleRun), artifact: list })).toMatchObject({ artifact: list });
    expect(await refusal(() => reads.taskResultImage!(principal, { task: "t-mine", run: String(second), artifact: cart }))).toMatchObject({ code: "not_found" });

    // The third passes with no picture: only the before side has one. A fourth with no check makes that out of date.
    const third = runOf(task, "third");
    checked(third, "c", 0, []);
    expect(await read(third)).toEqual([[[visibleRun, cart], null, "fixed"]]);
    const fourth = runOf(task, "fourth");
    store.recordOutcomeFacts(fourth, { headRevision: "d".repeat(40) });
    store.finishRun(fourth, { outcome: "built", committed: true, now: T0 });
    expect(await read(fourth)).toEqual([[[visibleRun, cart], null, "out-of-date"]]);
    // Once a fifth saves pictures, still unchecked, its page compares its own and never the checked build's.
    const fifth = runOf(task, "fifth");
    const fifthList = storeEvidence(store, evidenceRoot, fifth, "screenshot", "list.png", png(9, 100), "agent-claimed screenshot at evidence/list.png (validated png)", T0);
    store.recordOutcomeFacts(fifth, { headRevision: "e".repeat(40) });
    store.finishRun(fifth, { outcome: "built", committed: true, now: T0 });
    expect(await read(fifth)).toEqual([[[visibleRun, list], [fifth, fifthList], "out-of-date"]]);

    // A saved pair that names a run out of this person's view is left out whole.
    store.handle.prepare("UPDATE evidence_pair SET before_run = ?").run(hiddenRun);
    expect(await read(second)).toEqual([[[second, menuBefore], [second, menuAfter], null]]);
  });

  test("a zero in an unverified log cannot make the phone report a passing check", async () => {
    store.recordOutcomeFacts(visibleRun, { headRevision: "a".repeat(40) });
    storeEvidence(store, evidenceRoot, visibleRun, "check-log", "check.log", Buffer.from("$ npm test\n(exit 0)"), "npm test", T0);
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    const result = await reads.taskResult!(principal, { task: "t-mine", run: String(visibleRun) });
    expect(result).toMatchObject({ proof: [{ result: expect.stringMatching(/unavailable/i) }] });
    expect(JSON.stringify(result)).not.toMatch(/passed/i);
  });

  test("a failed check is shown by its own command and exit, not the checkout or setup logged before it", async () => {
    const step = (label: string, command: string, exit: number, out: string) => `=== ${label} ===\n$ ${command}\n(exit ${exit})\n\n--- stdout ---\n${out}\n\n--- stderr ---\n`;
    const log = [step("Checkout", "git worktree add --detach <fresh folder> abc", 0, ""), step("Approved project setup", "npm ci", 0, "added 9 packages"),
      step("Quick check", "npm run quick", 2, "Error: totals are wrong")].join("\n");
    const batch = [step("Batch of 2: t-mine, t-b · checkout", "git worktree add --detach <temporary folder> abc", 0, ""), step("Batch of 2: t-mine, t-b · merge t-mine", "git merge --no-ff abc", 1, "CONFLICT"),
      step("t-mine on its own · full check on abc1234", "npm run full", 3, "Error: totals are wrong")].join("\n");
    const logOf = (name: string, text: string) => storeEvidence(store, evidenceRoot, visibleRun, "check-log", name, Buffer.from(text), "check", T0, { captureStatus: "failed" });
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    logOf("batch.log", batch);
    expect(await reads.taskResult!(principal, { task: "t-mine" })).toMatchObject({ checks: { command: "npm run full", exitCode: 3 } });
    // The batch's own output can't pose as a later check that passed.
    logOf("forged.log", step("Batch of 2: t-mine, t-b · full check on abc1234", "npm run full", 4, step("t-mine on its own · full check on abc1234", "npm run full", 0, "ok")));
    expect(await reads.taskResult!(principal, { task: "t-mine" })).toMatchObject({ checks: { status: "failed", exitCode: 4 } });
    logOf("check.log", log);
    expect(await reads.taskResult!(principal, { task: "t-mine" })).toMatchObject({ checks: { status: "failed", command: "npm run quick", exitCode: 2 } });
  });

  test("a result with nothing saved sends no screenshots and no checks", async () => {
    store.finishRun(visibleRun, { outcome: "built", committed: true, now: T0 });
    expect(await reads.taskResult!(principal, { task: "t-mine" })).toMatchObject({ run: visibleRun, screenshots: [], checks: null });
  });

  test("bad parameters and cursors are refused with their own codes; hello names exactly its documented fields", async () => {
    expect(await refusal(() => reads.taskSteps(principal, {}))).toMatchObject({ code: "invalid_params" });
    expect(await refusal(() => reads.taskSteps(principal, { task: 7 }))).toMatchObject({ code: "invalid_params" });
    expect(await refusal(() => reads.runWindowRead(principal, { run: "0" }))).toMatchObject({ code: "invalid_params" });
    expect(await refusal(() => reads.workRows(principal, { view: "nonsense" }))).toMatchObject({ code: "invalid_params" });
    expect(await refusal(() => reads.workRows(principal, { cursor: "" }))).toMatchObject({ code: "invalid_cursor" });
    expect(await refusal(() => reads.workRows(principal, { cursor: "not-a-cursor" }))).toMatchObject({ code: "invalid_cursor" });
    expect(await refusal(() => reads.workRows(principal, { order: "sideways" }))).toMatchObject({ code: "invalid_params" });
    // Oldest first reads like any other view (the Mac sorts and pages it).
    expect(JSON.stringify(await reads.workRows(principal, { view: "needs-you", order: "oldest" }))).toContain('"room":"workspace"');
    expect(await reads.whatsNew!(principal, { before: "0.0.0" })).toMatchObject({ versions: [], before: "0.0.0", earlier: null });
    for (const before of ["invalid", "2026-01-01", "0.9.2.1"]) {
      expect(await refusal(() => reads.whatsNew!(principal, { before }))).toMatchObject({ code: "invalid_params" });
    }
    const hello = await reads.deviceHello(principal) as Record<string, unknown>;
    expect(Object.keys(hello).sort()).toEqual(["account", "deviceId", "toolroll", "version", "workspaceId", "workspaceLabel"]);
    expect(hello).toMatchObject({ account: "bea", deviceId: "dev_bea", workspaceId: principal.workspaceId });
  });
});

describe("workspace.events: the console's room stream for the phone", () => {
  type Record = { k: string; room?: string };
  /** The records a stream has sent, and a wait for one: the requirement's own 2 s is the ceiling, the record the fact. */
  function listen(rooms: string[], device = principal) {
    const records: Record[] = [];
    const ends: string[] = [];
    const waiters = new Set<() => void>();
    const sub = reads.workspaceEvents!(device, { rooms }, raw => { records.push(JSON.parse(raw.toString("utf8")) as Record); for (const w of [...waiters]) w(); },
      reason => { ends.push(reason ?? "done"); for (const w of [...waiters]) w(); });
    const until = (found: () => boolean): Promise<void> => new Promise((resolve, reject) => {
      if (found()) { resolve(); return; }
      const check = () => { if (found()) { waiters.delete(check); clearTimeout(timer); resolve(); } };
      const timer = setTimeout(() => { waiters.delete(check); reject(new Error(`not within 2 s: ${JSON.stringify(records)}`)); }, 2_000); // guard: bound the 2 s delivery requirement itself; the record arriving is the fact waited on
      waiters.add(check);
    });
    return { sub, records, ends, until };
  }

  test("opening on the Mac changes only this person's phone workspace and clears its badge", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 });
    place("t-question", repo);
    const alex = { ...principal, accountName: "alex", deviceId: "dev_alex" };
    savePendingDevice(store.handle, { ...alex, deviceName: "Alex's iPhone", phoneStaticPub: Buffer.alloc(32, 4),
      deviceRelayPub: Buffer.alloc(32, 5), devicePsk: Buffer.alloc(32, 6), accountGeneration: store.accountOf("alex")!.generation, createdAt: T0.toISOString() });
    expect(activatePendingDevice(store, alex.deviceId, T0)).toBe("activated");
    const id = "b".repeat(64), csrf = "c".repeat(64), host = "127.0.0.1:49321";
    store.saveWebSession({ idHash: PersistentSessions.hash(id), account: "bea", csrf, role: "approver",
      generation: store.approverGeneration("bea")!, createdAt: T0.getTime(), lastSeen: T0.getTime(), project: repo, projectRevision: 0,
      ssoAt: null, agent: null, address: null, authority: "full", localGeneration: null, keyEpoch: null, keyHash: null });
    const list = (device: PairedDevicePrincipal) => reads.workRows(device, { view: "needs-you" }) as Promise<WorkRows>;
    const before = await list(principal);
    const { opening } = await reads.taskSteps(principal, { task: "t-question" }) as StepCards;
    const mine = listen(["workspace"]), other = listen(["workspace"], alex);
    try {
      const changes = (watch: typeof mine) => watch.records.filter(one => one.k === "change");
      for (const watch of [mine, other]) await watch.until(() => changes(watch).length === 1);
      const result = await serverRequest(server, "/engine/chat/thread/task%3At-question/read",
        { host, origin: "http://" + host, cookie: SESSION_COOKIE + "=" + id, "x-csrf-token": csrf, "content-type": "application/json" },
        { method: "POST", body: JSON.stringify({ opening }) });
      expect(result.status).toBe(200);
      await mine.until(() => changes(mine).length > 1);
      expect(changes(mine).slice(1)).toEqual([{ k: "change", room: "workspace" }]);
      expect(changes(other)).toHaveLength(1);
      const after = await list(principal);
      expect(after.alertBadge).toBe(before.alertBadge! - 1);
      expect(after.rows.find(row => row.id === "t-question")).toMatchObject({ seen: true });
      expect((await list(alex)).rows.find(row => row.id === "t-question")).toMatchObject({ seen: false });
      const theirs = await reads.taskSteps(alex, { task: "t-question" }) as StepCards;
      await reads.threadOpened!(alex, { opening: theirs.opening });
      await other.until(() => changes(other).length > 1);
      expect(changes(mine)).toHaveLength(2);
    } finally {
      for (const watch of [mine, other]) if (watch.sub.ok) watch.sub.unsubscribe();
    }
  });

  test("a store write reaches the phone within 2 s with no poll, naming only the room", async () => {
    const watch = listen(["workspace", "task:t-mine"]);
    expect(watch.sub.ok).toBe(true);
    // Joining says where each room stands (as a page's join does).
    await watch.until(() => watch.records.filter(one => one.k === "change").length >= 2);
    const before = watch.records.length;
    store.createTask({ id: "t-new", title: "Something new" }, new Date());
    await watch.until(() => watch.records.slice(before).some(one => one.k === "change" && one.room === "workspace"));
    // Never content: a room and what happened, nothing else.
    for (const one of watch.records) expect(Object.keys(one).sort()).toEqual(one.k === "tick" || one.k === "reload" ? ["k"] : ["k", "room"]);
    if (watch.sub.ok) watch.sub.unsubscribe();
  });

  test("a revoked iPhone hears gone and the stream ends; a hidden task's room and rooms the phone has no screen for are refused", async () => {
    expect(reads.workspaceEvents!(principal, { rooms: ["task:t-hidden"] }, () => {}, () => {})).toMatchObject({ ok: false, code: "not_found" });
    expect(reads.workspaceEvents!(principal, { rooms: ["task:t-nothing"] }, () => {}, () => {})).toMatchObject({ ok: false, code: "not_found" });
    expect(reads.workspaceEvents!(principal, { rooms: ["flow:1"] }, () => {}, () => {})).toMatchObject({ ok: false, code: "invalid_params" });
    expect(reads.workspaceEvents!(principal, { rooms: ["workspace", "workspace"] }, () => {}, () => {})).toMatchObject({ ok: false, code: "invalid_params" });
    expect(reads.workspaceEvents!(principal, { rooms: [] }, () => {}, () => {})).toMatchObject({ ok: false, code: "invalid_params" });
    expect(reads.workspaceEvents!(principal, { rooms: ["workspace"], extra: 1 }, () => {}, () => {})).toMatchObject({ ok: false, code: "invalid_params" });
    const watch = listen(["workspace", "task:t-mine"]);
    expect(watch.sub.ok).toBe(true);
    await watch.until(() => watch.records.length >= 2);
    revokePairedDeviceRecord(store.handle, "dev_bea", new Date(), "removed");
    await watch.until(() => watch.ends.length > 0);
    expect(watch.records.filter(one => one.k === "gone").map(one => one.room).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["task:t-mine", "workspace"]);
    expect(watch.ends).toEqual(["done"]);
    // And a retired phone can't open one.
    expect(reads.workspaceEvents!(principal, { rooms: ["workspace"] }, () => {}, () => {})).toMatchObject({ ok: false, code: "standing_revoked" });
  });

  test("a task the phone can't have says gone for that room only: the rest of the stream opens and a later write still arrives", async () => {
    const watch = listen(["workspace", "task:t-deleted", "task:t-hidden", "threads"]);
    expect(watch.sub.ok).toBe(true);
    await watch.until(() => watch.records.some(one => one.k === "change" && one.room === "workspace"));
    expect(watch.records.filter(one => one.k === "gone").map(one => one.room).sort((a, b) => String(a).localeCompare(String(b)))).toEqual(["task:t-deleted", "task:t-hidden", "threads"]);
    const before = watch.records.length;
    store.createTask({ id: "t-later", title: "Later" }, new Date());
    await watch.until(() => watch.records.slice(before).some(one => one.k === "change" && one.room === "workspace"));
    expect(watch.ends).toEqual([]);
    if (watch.sub.ok) watch.sub.unsubscribe();
    // More runs than a phone streams at once is a bad ask, not a gone.
    expect(reads.workspaceEvents!(principal, { rooms: ["agent:1", "agent:2", "agent:3", "agent:4", "agent:5"] }, () => {}, () => {})).toMatchObject({ ok: false, code: "invalid_params" });
  });

  test("a run's log that grows with no store write reaches every agent room within 2 s, several runs on one stream", async () => {
    const second = runOf(place("t-second", repo), "c");
    const watch = listen(["workspace", `agent:${visibleRun}`, `agent:${second}`]);
    expect(watch.sub.ok).toBe(true);
    await watch.until(() => watch.records.filter(one => one.k === "change").length >= 3);
    mkdirSync(liveDir(evidenceRoot), { recursive: true, mode: 0o700 });
    const before = watch.records.length;
    appendFileSync(liveLogPath(evidenceRoot, second), `${JSON.stringify({ k: "say", t: ["building"] })}\n`);
    await watch.until(() => watch.records.slice(before).some(one => one.k === "change" && one.room === `agent:${second}`));
    const helpers = watch.records.length;
    appendFileSync(liveSubLogPath(evidenceRoot, visibleRun), `${JSON.stringify({ k: "say", t: ["helping"] })}\n`);
    await watch.until(() => watch.records.slice(helpers).some(one => one.k === "change" && one.room === `agent:${visibleRun}`));
    if (watch.sub.ok) watch.sub.unsubscribe();
  });

  test("one run watch carries the main log and the helpers' (file: all); a helper cursor alone is refused", () => {
    const sub = reads.runWatchSubscribe!(principal, { run: String(visibleRun), file: "all" }, () => {}, () => {});
    expect(sub.ok).toBe(true);
    if (sub.ok) sub.unsubscribe();
    expect(reads.runWatchSubscribe!(principal, { run: String(visibleRun), subCursor: "x" }, () => {}, () => {})).toMatchObject({ ok: false, code: "invalid_params" });
    expect(reads.runWatchSubscribe!(principal, { run: String(hiddenRun), file: "all" }, () => {}, () => {})).toMatchObject({ ok: false, code: "not_found" });
  });
});

test("appearance follows the paired account and stops at revocation", () => {
  const value = { theme: "salt-air", accent: "system", scheme: "auto", interface: "glass" };
  const save = (params: Record<string, unknown>) => reads.appearance!(principal, params, true);
  expect(() => save({ ...value, account: "alex" })).toThrow();
  expect(save(value)).toMatchObject(value);
  expect(save({ ...value, theme: "fern-print", migrate: "1" })).toMatchObject(value);
  expect(reads.appearance!(principal, {}, false)).toMatchObject(value);
  revokePairedDeviceRecord(store.handle, principal.deviceId, new Date(), "removed");
  expect(() => save({ ...value, theme: "fern-print" })).toThrow();
});

test("Archived returns only put-away tasks in scope and a restore stamp", async () => {
  for (const [task, where] of [["later", repo], ["secret", hidden]] as const) {
    place(task, where);
    expect(archiveTaskFamily(store, task, { by: "alex", byKind: "person", reason: "Later", rule: null }, T0).ok).toBe(true);
  }
  const archived = await reads.workRows(principal, { view: "archived" }) as WorkRows;
  expect(archived.rows[0]).not.toHaveProperty("seen");
  place("cancelled", repo);
  store.setTaskState("cancelled", "cancelled", T0);
  for (const task of ["later", "cancelled"]) {
    store.handle.prepare("UPDATE task_ref SET revision_of = 'missing-parent' WHERE external_id = ?").run(task);
    expect(store.taskFamilyOf(task, [repo], false)?.problem).not.toBeNull();
    expect.soft(await reads.taskSteps(principal, { task }, true)).not.toHaveProperty("resultAsk");
  }
  expect(archived).toMatchObject({ rows: [{ id: "later", archived: { reason: "Later" }, familyStamp: expect.stringMatching(/^[a-f0-9]{64}$/) }] });
});

test("a held flow offers Restore for its visible primary task only", async () => {
  const flow = store.createFlow({ repo, name: "Review", by: "bea",
    definitionJson: JSON.stringify(flowFromSteps([{ title: "Review", kind: "approval" }], null)) }, T0);
  const stage = JSON.parse(store.getFlow(flow)!.definitionJson).stages[0].id as string;
  for (const [task, where] of [["my-build", repo], ["hidden-build", hidden]] as const) {
    place(task, where);
    const card = store.addFlowCard({ flow, title: "Review changes", description: null, stage, by: "bea", byKind: "person" }, T0);
    store.handle.prepare("UPDATE flow_card SET primary_task = ? WHERE id = ?").run(task, card);
    expect(archiveTaskFamily(store, task, { by: "alex", byKind: "person", reason: "Later", rule: null }, T0).ok).toBe(true);
  }
  const result = JSON.stringify(await reads.workRows(principal, { view: "needs-you" }));
  expect(result).toContain('"restoreTask":"my-build"');
  expect(result).not.toContain("hidden-build");
});
