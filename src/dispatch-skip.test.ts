/**
 * Dispatch skip recording, stalled-task alerting, lead wake, claim resolution,
 * task show skip diagnostics, and v216 -> v217 migration integrity.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { acquire, release } from "./claim.js";
import { assignmentOf } from "./assignment.js";
import { assignmentPresentationOf } from "./assignment-presentation.js";
import { ASSIGNMENT_STATUS_ACTION, parseAssignmentStatusEvent } from "./assignment-status.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { workIndexTask } from "./work-index.js";
import { taskWorkSummaryOf } from "./work-summary.js";
import {
  DISPATCH_STALLED_KIND,
  currentStallNotification,
  dispatchSkipsFor,
  dispatchStalledKey,
  newSkipLines,
  noteStalledDispatch,
  openStalledNotification,
  recordDispatchSkips,
  stalledDispatchTasks,
} from "./dispatch-skip.js";
import { setFallbackChain } from "./fallback.js";
import { setAuthMode } from "./keys.js";
import { configureLeadFollow, runLeadFollowPass } from "./lead-follow.js";
import type { LeadTurnInput, LeadTurnOutcome } from "./lead.js";
import { EXIT, runOperate } from "./operate.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION, type ChatConfig, type Store } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V216_SHAPE_SHA256, v216Schema } from "../test/schema-history.js";

describe("dispatch_skip recording and stalled-task alerting", () => {
  let root: string, repo: string, pool: string, evidence: string, dbFile: string;
  let store: Store, who: VerifiedApprover, session: number, thread: number, approverToken: string;
  const runnerToken = "tok-builder-1";
  const t0 = new Date("2026-12-05T10:00:00.000Z");
  let clockNow: Date = t0;
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  let leadWakes: { requestId: string; context: string }[] = [];

  beforeEach(() => {
    clockNow = t0;
    leadWakes = [];
    root = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-skip-")));
    repo = join(root, "repo");
    pool = join(root, "pool");
    evidence = join(root, "evidence");
    dbFile = join(root, "orders.db");
    mkdirSync(repo);
    mkdirSync(pool);
    mkdirSync(evidence);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "README.md"), "Stall alert fixture\n");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-qm", "seed"]);

    store = openStore(dbFile);
    for (const phase of ["build", "plan", "review"] as const) {
      store.setPhaseConfig("installation", phase, "claude", "sonnet", "operator", t0);
    }
    register(store, { name: "builder-1", host: "h", capacity: 1, repos: [repo], now: t0, newToken: () => runnerToken });
    const added = addApprover(store, "operator", t0);
    if (!added.ok) throw Error("approver");
    approverToken = added.token;
    const verified = verifyApproverStanding(store, "operator", store.accountOf("operator")!.generation, [repo]);
    if (!verified.ok) throw Error("verified");
    who = verified.who;
    session = store.mintLeadSession(
      { approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" },
      t0,
    );
    thread = store.openLeadThread(who.name, who.ceilingDigest, t0).thread.id;
    if (!configureLeadFollow(store, who, store.getLeadSession(session)!, store.getLeadThread(thread)!, true, t0)) {
      throw Error("follow");
    }
  });

  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const fileApproved = (id: string, now: Date): number => {
    const made = fileTaskProposal(store, { id, title: `Task ${id}`, repo, filedVia: "cli", planning: "skip" }, now);
    if (!made.ok) throw Error(made.message);
    propose(store, { taskId: id, goal: `Deliver ${id}`, now });
    const ok = approve(store, id, "operator", now, store.getScope(id)!.digest, approverToken);
    if (!ok.ok) throw Error(ok.reason);
    return store.refFor("built-in", id).id;
  };

  const runTick = async (now: Date, pauseAdmission = false) => {
    clockNow = now;
    store.touchRunner("builder-1", now);
    const lines: string[] = [];
    const code = await runOperate(
      "tick",
      ["--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--json"],
      line => lines.push(line),
      {
        databaseFile: dbFile,
        now: clockNow,
        ...(pauseAdmission ? { shouldPauseAdmission: () => true } : {}),
      },
    );
    return { code, lines, envelope: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
  };

  const runTurn = async (input: LeadTurnInput): Promise<LeadTurnOutcome> => {
    leadWakes.push({ requestId: input.requestId ?? "", context: input.context ?? "" });
    const now = clockNow;
    const opened = store.openLeadTurn(
      { approver: who.name, session, thread, credentialKey: "fixture", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 },
      now,
    );
    if (!opened.ok) throw Error(opened.reason);
    const started = store.startLeadTurn(opened.id, now);
    if (!started.ok) throw Error("start");
    store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Noted.", activity: "" } }, now);
    return { ok: true, turn: opened.id, reply: "Noted.", activity: "", proposals: 0, steps: 1, stoppedAtCap: false, settledMicrousd: 0 };
  };

  const leadPass = (now: Date) => {
    clockNow = now;
    store.touchRunner("builder-1", now);
    return runLeadFollowPass({
      store,
      repos: () => [repo],
      evidenceRoot: evidence,
      clock: () => clockNow,
      provider: () => ({ config: {} as ChatConfig, key: null }),
      runTurn,
    });
  };

  const stallNotifications = (taskRef: number) =>
    store.listNotifications("all").filter(one => one.kind === DISPATCH_STALLED_KIND && one.taskRef === taskRef);

  test("a detached project explains the refusal until a branch is checked out, even before a claim", async () => {
    const id = "t-branch", taskRef = fileApproved(id, t0);
    const access = { principal: "operator" as const, repos: [repo], includeUnplaced: false };
    const status = () => workIndexTask(store, id, clockNow, access)!.status;
    const diagnosis = () => diagnoseTaskDispatch(store, id, clockNow);
    expect(diagnosis()?.code).toBe("ready");
    execFileSync("git", ["-C", repo, "switch", "--detach", "-q"]);
    const refused = await runTick(t0);
    expect(refused.code).toBe(EXIT.refused);
    expect(refused.lines.join(" ")).toContain("has no branch checked out");
    expect(diagnosis()).toMatchObject({ condition: "waiting", summary: "Project isn't on a branch", detail: expect.stringContaining("Switch it to a branch") });
    expect(status()).toMatchObject({ label: diagnosis()?.summary, detail: diagnosis()?.detail });
    expect(taskWorkSummaryOf(store, id, clockNow, access)?.status).toMatchObject({ detail: diagnosis()?.detail, views: expect.arrayContaining(["needs-you"]) });
    const lines: string[] = [];
    await runOperate("task", ["show", id], line => lines.push(line), { databaseFile: dbFile, now: clockNow });
    expect(lines.join("\n").match(/Switch it to a branch/g)).toHaveLength(1);
    expect(dispatchSkipsFor(store, taskRef)).toMatchObject([{ reason: "project-detached" }]);
    recordDispatchSkips(store, [{ taskRef, taskId: id, reason: "another-skip" }], t0);
    execFileSync("git", ["-C", repo, "switch", "-q", "main"]);
    await runTick(at(1), true);
    expect(dispatchSkipsFor(store, taskRef).map(one => one.reason)).toEqual(["another-skip"]);
    expect(diagnosis()?.code).toBe("ready");
    expect(status().detail).not.toContain("branch");
  });

  test("fake clock: 11 min skipped produces one notification and one lead wake, shown in task show and resolved on claim", async () => {
    const taskRef = fileApproved("t-stall", t0);
    // Report claude unavailable so tickCommand skips the approved task cleanly.
    store.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unavailable", reason: "not-signed-in", probe: "fixture" }], t0);

    // Baseline follow scan at t=0 sees normal queued task ("working").
    await leadPass(t0);
    expect(leadWakes).toHaveLength(0);
    expect(assignmentOf(store, "t-stall", t0, { principal: "operator", repos: [repo] }, evidence)?.state).toBe("working");

    // First tick at t=0: records the skip, returns it in newSkips, formats one log line.
    const first = await runTick(t0);
    expect(first.code).toBe(EXIT.refused);
    expect(first.envelope["reason"]).toBe("nothing-dispatched");
    expect(first.envelope["newSkips"]).toEqual([
      expect.objectContaining({ taskRef, taskId: "t-stall", reason: "provider-unavailable" }),
    ]);
    expect(newSkipLines(first.lines)).toEqual([expect.stringContaining("skipped t-stall (provider-unavailable:")]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([
      expect.objectContaining({ taskRef, reason: "provider-unavailable", firstSeen: t0.toISOString(), lastSeen: t0.toISOString(), count: 1 }),
    ]);

    // Second tick at t=5 min: increments count, keeps first_seen, emits NO duplicate newSkips log line.
    const second = await runTick(at(5));
    expect(second.code).toBe(EXIT.refused);
    expect(second.envelope["newSkips"]).toEqual([]);
    expect(newSkipLines(second.lines)).toEqual([]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([
      expect.objectContaining({ firstSeen: t0.toISOString(), lastSeen: at(5).toISOString(), count: 2 }),
    ]);

    // task show answers "why isn't this running" with durable skip history.
    const showLines: string[] = [];
    const showCode = await runOperate("task", ["show", "t-stall"], line => showLines.push(line), {
      databaseFile: dbFile,
      now: at(5),
    });
    expect(showCode).toBe(EXIT.ok);
    expect(showLines.join("\n")).toContain("skipped: provider-unavailable (2x");

    // At exactly 10 min (not > 10 min): no alert, no lead wake.
    expect(noteStalledDispatch(store, "builder-1", at(10), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toHaveLength(0);
    await leadPass(at(10));
    expect(leadWakes).toHaveLength(0);

    // At 11 min (> 10 min) with a free builder: tick updates skip, follow-up beat alerts ONCE.
    await runTick(at(11));
    expect(dispatchSkipsFor(store, taskRef)[0]?.count).toBe(3);

    const seqBefore = store.wakeSeq();
    const alerted = noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] });
    expect(alerted).toEqual([
      expect.objectContaining({ taskRef, taskId: "t-stall", firstSeen: t0.toISOString(), reason: "provider-unavailable", count: 3 }),
    ]);
    expect(store.wakeSeq()).toBeGreaterThan(seqBefore);

    const notifications = stallNotifications(taskRef);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({
      dedupeKey: dispatchStalledKey(taskRef, t0.toISOString()),
      kind: DISPATCH_STALLED_KIND,
      pushClass: "attention",
      resolvedAt: null,
    });
    expect(assignmentOf(store, "t-stall", at(11), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");

    // Lead follow observes "stalled" and wakes the lead exactly once.
    await leadPass(at(11));
    await leadPass(at(11.5));
    expect(leadWakes).toHaveLength(1);
    expect(JSON.parse(leadWakes[0]!.context.split("\n")[1]!)).toEqual([
      expect.objectContaining({ task: "t-stall", state: "stalled" }),
    ]);
    const statusRow = store.handle
      .prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = ? ORDER BY id DESC LIMIT 1")
      .get("t-stall", ASSIGNMENT_STATUS_ACTION);
    expect(parseAssignmentStatusEvent(String(statusRow?.["outcome"]))?.assignment.state).toBe("stalled");

    // Subsequent follow-up beats and lead passes during the same episode produce NO second notification or wake.
    expect(noteStalledDispatch(store, "builder-1", at(12), { repos: [repo] })).toEqual([]);
    await leadPass(at(12));
    expect(noteStalledDispatch(store, "builder-1", at(15), { repos: [repo] })).toEqual([]);
    await leadPass(at(15));
    expect(stallNotifications(taskRef)).toHaveLength(1);
    expect(leadWakes).toHaveLength(1);

    // Claiming the task clears dispatch_skip rows and resolves the stall notification and state.
    const claimed = acquire(store, taskRef, "builder-1", { now: at(16), token: runnerToken });
    expect(claimed.ok).toBe(true);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([]);
    expect(openStalledNotification(store, taskRef)).toBeNull();
    expect(stallNotifications(taskRef)).toEqual([
      expect.objectContaining({ resolvedAt: at(16).toISOString() }),
    ]);
    expect(assignmentOf(store, "t-stall", at(16), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("working");

    // Follow pass after claim does not wake the lead again.
    await leadPass(at(16));
    expect(leadWakes).toHaveLength(1);

    // A later requeue starts a fresh episode with a new first_seen and can alert once again.
    if (!claimed.ok) throw Error("unreachable");
    release(store, claimed.claim.leaseId, at(17));
    recordDispatchSkips(store, [{ taskRef, taskId: "t-stall", reason: "provider-unavailable", detail: "signed out again" }], at(18));
    expect(noteStalledDispatch(store, "builder-1", at(29), { repos: [repo] })).toHaveLength(1);
    expect(stallNotifications(taskRef)).toHaveLength(2);
  });

  test("a busy builder suppresses the stall alert until capacity frees up", () => {
    const stalledRef = fileApproved("t-waiting", t0);
    const busyRef = fileApproved("t-busy", t0);

    const held = acquire(store, busyRef, "builder-1", { now: t0, token: runnerToken });
    expect(held.ok).toBe(true);

    recordDispatchSkips(store, [{ taskRef: stalledRef, taskId: "t-waiting", reason: "provider-unavailable", detail: "signed out" }], t0);

    store.touchRunner("builder-1", at(11));
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(stalledRef)).toHaveLength(0);
    expect(assignmentOf(store, "t-waiting", at(11), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("working");

    if (!held.ok) throw Error("unreachable");
    store.touchRunner("builder-1", at(12));
    release(store, held.claim.leaseId, at(12));
    expect(noteStalledDispatch(store, "builder-1", at(12), { repos: [repo] })).toHaveLength(1);
    expect(stallNotifications(stalledRef)).toHaveLength(1);
    expect(assignmentOf(store, "t-waiting", at(12), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");
  });

  test("unapproved tasks record skips once but never trigger stall alerts", async () => {
    const made = fileTaskProposal(store, { id: "t-unapproved", title: "Unapproved task", repo, filedVia: "cli", planning: "skip" }, t0);
    if (!made.ok) throw Error(made.message);
    const taskRef = store.refFor("built-in", "t-unapproved").id;

    const first = await runTick(t0);
    expect(first.envelope["newSkips"]).toEqual([
      expect.objectContaining({ taskRef, taskId: "t-unapproved", reason: "unapproved" }),
    ]);
    const second = await runTick(at(11));
    expect(second.envelope["newSkips"]).toEqual([]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([
      expect.objectContaining({ reason: "unapproved", count: 2 }),
    ]);

    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toHaveLength(0);
  });

  test("paused or dependency-blocked tasks never generate false stall alerts, and pausing resolves an open alert", () => {
    // 1. Previously skipped task paused by its owner before 10 min must not alert at 11 min.
    const pausedRef = fileApproved("t-paused-after-skip", t0);
    recordDispatchSkips(store, [{ taskRef: pausedRef, taskId: "t-paused-after-skip", reason: "provider-unavailable", detail: "signed out" }], t0);
    store.hold(pausedRef, "Waiting on owner", null, at(5));
    expect(stalledDispatchTasks(store, at(11), { runner: "builder-1", repos: [repo] })).toEqual([]);
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(pausedRef)).toHaveLength(0);

    // 2. Previously skipped task blocked by an unmet dependency must not alert at 11 min.
    fileApproved("t-blocker", t0);
    const blockedRef = fileApproved("t-blocked-after-skip", t0);
    recordDispatchSkips(store, [{ taskRef: blockedRef, taskId: "t-blocked-after-skip", reason: "provider-unavailable", detail: "signed out" }], t0);
    expect(store.addEdge("t-blocked-after-skip", "t-blocker").ok).toBe(true);
    expect(stalledDispatchTasks(store, at(11), { runner: "builder-1", repos: [repo] })).toEqual([]);
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(blockedRef)).toHaveLength(0);

    // 3. Pausing an already-alerted task clears stalled state and resolves its open stall alert.
    const activeRef = fileApproved("t-alerted-then-paused", t0);
    recordDispatchSkips(store, [{ taskRef: activeRef, taskId: "t-alerted-then-paused", reason: "provider-unavailable", detail: "signed out" }], t0);
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toHaveLength(1);
    const stalledSnap = assignmentOf(store, "t-alerted-then-paused", at(11), { principal: "operator", repos: [repo] }, evidence)!;
    expect(stalledSnap.state).toBe("stalled");
    // Presentation must place a stalled assignment in Needs you with rank 0.
    const presentation = assignmentPresentationOf(stalledSnap);
    expect(presentation.status.label).toBe("Needs you");
    expect(presentation.status.views).toEqual(["all", "needs-you"]);
    expect(presentation.status.rank).toBe(0);

    store.hold(activeRef, "Owner paused", null, at(12));
    expect(assignmentOf(store, "t-alerted-then-paused", at(12), { principal: "operator", repos: [repo] }, evidence)?.state).not.toBe("stalled");
    expect(noteStalledDispatch(store, "builder-1", at(13), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(activeRef)).toEqual([expect.objectContaining({ resolvedAt: at(13).toISOString() })]);
  });

  test("claiming retains closed skip episode history with ended_at and no-op stall sweeps take no write transaction", () => {
    const taskRef = fileApproved("t-history", t0);
    recordDispatchSkips(store, [{ taskRef, taskId: "t-history", reason: "provider-unavailable", detail: "signed out" }], t0);
    recordDispatchSkips(store, [{ taskRef, taskId: "t-history", reason: "provider-unavailable", detail: "still signed out" }], at(4));

    // Claiming closes the active episode with ended_at rather than deleting it.
    const firstClaim = acquire(store, taskRef, "builder-1", { now: at(6), token: runnerToken });
    expect(firstClaim.ok).toBe(true);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([]);
    const closedRows = store.handle
      .prepare("SELECT reason, detail, first_seen, last_seen, ended_at, count FROM dispatch_skip WHERE task_ref = ? ORDER BY first_seen ASC")
      .all(taskRef);
    expect(closedRows).toEqual([
      {
        reason: "provider-unavailable",
        detail: "still signed out",
        first_seen: t0.toISOString(),
        last_seen: at(4).toISOString(),
        ended_at: at(6).toISOString(),
        count: 2,
      },
    ]);

    // A later requeue starts a distinct second episode without overwriting the closed history.
    if (!firstClaim.ok) throw Error("unreachable");
    release(store, firstClaim.claim.leaseId, at(7));
    recordDispatchSkips(store, [{ taskRef, taskId: "t-history", reason: "provider-unavailable", detail: "signed out again" }], at(8));
    expect(dispatchSkipsFor(store, taskRef)).toEqual([
      expect.objectContaining({ firstSeen: at(8).toISOString(), lastSeen: at(8).toISOString(), count: 1 }),
    ]);
    const allRows = store.handle
      .prepare("SELECT reason, first_seen, ended_at, count FROM dispatch_skip WHERE task_ref = ? ORDER BY first_seen ASC")
      .all(taskRef);
    expect(allRows).toHaveLength(2);
    expect(allRows[0]).toMatchObject({ first_seen: t0.toISOString(), ended_at: at(6).toISOString(), count: 2 });
    expect(allRows[1]).toMatchObject({ first_seen: at(8).toISOString(), ended_at: null, count: 1 });

    // Scanning when no episode has exceeded the stall threshold (at(12) is only 4 min past at(8)) opens zero write transactions.
    const transactSpy = vi.spyOn(store, "transact");
    try {
      expect(noteStalledDispatch(store, "builder-1", at(12), { repos: [repo] })).toEqual([]);
      expect(transactSpy).not.toHaveBeenCalled();

      // Once overdue (at(19) is 11 min past at(8)), one write transaction alerts, then repeat sweeps take zero write transactions.
      expect(noteStalledDispatch(store, "builder-1", at(19), { repos: [repo] })).toHaveLength(1);
      expect(transactSpy).toHaveBeenCalledTimes(1);
      transactSpy.mockClear();
      expect(noteStalledDispatch(store, "builder-1", at(20), { repos: [repo] })).toEqual([]);
      expect(transactSpy).not.toHaveBeenCalled();
    } finally {
      transactSpy.mockRestore();
    }
  });

  test("stall clock starts no earlier than approval and re-approval opens a fresh episode", async () => {
    const made = fileTaskProposal(store, { id: "t-late-approve", title: "Approved later", repo, filedVia: "cli", planning: "skip" }, t0);
    if (!made.ok) throw Error(made.message);
    const taskRef = store.refFor("built-in", "t-late-approve").id;

    await runTick(t0);
    await runTick(at(20));
    expect(dispatchSkipsFor(store, taskRef)).toEqual([
      expect.objectContaining({ reason: "unapproved", firstSeen: t0.toISOString(), count: 2 }),
    ]);
    expect(stalledDispatchTasks(store, at(30), { runner: "builder-1", repos: [repo] })).toEqual([]);

    store.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unavailable", reason: "not-signed-in", probe: "fixture" }], at(30));
    propose(store, { taskId: "t-late-approve", goal: "Deliver t-late-approve", now: at(30) });
    const approved = approve(store, "t-late-approve", "operator", at(30), store.getScope("t-late-approve")!.digest, approverToken);
    if (!approved.ok) throw Error(approved.reason);

    expect(stalledDispatchTasks(store, at(30), { runner: "builder-1", repos: [repo] })).toEqual([]);
    expect(noteStalledDispatch(store, "builder-1", at(30), { repos: [repo] })).toEqual([]);
    await runTick(at(31));
    expect(stalledDispatchTasks(store, at(40), { runner: "builder-1", repos: [repo] })).toEqual([]);
    expect(noteStalledDispatch(store, "builder-1", at(40), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toHaveLength(0);

    const candidates = stalledDispatchTasks(store, at(41), { runner: "builder-1", repos: [repo] });
    expect(candidates).toEqual([
      expect.objectContaining({
        taskRef,
        taskId: "t-late-approve",
        firstSeen: t0.toISOString(),
        episodeStart: at(30).toISOString(),
        reason: "provider-unavailable",
      }),
    ]);
    const alerted = noteStalledDispatch(store, "builder-1", at(41), { repos: [repo] });
    expect(alerted).toHaveLength(1);
    expect(stallNotifications(taskRef)).toEqual([
      expect.objectContaining({
        dedupeKey: dispatchStalledKey(taskRef, at(30).toISOString()),
        body: expect.stringContaining("for 11 min (provider-unavailable"),
        resolvedAt: null,
      }),
    ]);
    expect(noteStalledDispatch(store, "builder-1", at(42), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toHaveLength(1);

    propose(store, { taskId: "t-late-approve", goal: "Deliver t-late-approve v2", now: at(43) });
    expect(noteStalledDispatch(store, "builder-1", at(44), { repos: [repo] })).toEqual([]);
    const reapproved = approve(store, "t-late-approve", "operator", at(45), store.getScope("t-late-approve")!.digest, approverToken);
    if (!reapproved.ok) throw Error(reapproved.reason);
    expect(noteStalledDispatch(store, "builder-1", at(55), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toHaveLength(1);

    const freshAlert = noteStalledDispatch(store, "builder-1", at(56), { repos: [repo] });
    expect(freshAlert).toEqual([
      expect.objectContaining({ taskRef, episodeStart: at(45).toISOString() }),
    ]);
    expect(stallNotifications(taskRef)).toHaveLength(2);
    expect(stallNotifications(taskRef)[0]).toMatchObject({ dedupeKey: dispatchStalledKey(taskRef, at(30).toISOString()), resolvedAt: at(44).toISOString() });
    expect(stallNotifications(taskRef)[1]).toMatchObject({
      dedupeKey: dispatchStalledKey(taskRef, at(45).toISOString()),
      body: expect.stringContaining("for 11 min"),
      resolvedAt: null,
    });
  });

  test("a skip persisted after a concurrent claim recreates no rows, logs nothing and never alerts", () => {
    const taskRef = fileApproved("t-late-write", t0);
    recordDispatchSkips(store, [{ taskRef, taskId: "t-late-write", reason: "provider-unavailable", detail: "signed out" }], t0);
    const skip = [{ taskRef, taskId: "t-late-write", reason: "provider-unavailable", detail: "signed out" }];

    const observedSince = at(5);
    const claimed = acquire(store, taskRef, "builder-1", { now: at(5.5), token: runnerToken });
    expect(claimed.ok).toBe(true);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([]);
    expect(recordDispatchSkips(store, skip, at(6), { observedSince })).toEqual([]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([]);

    if (!claimed.ok) throw Error("unreachable");
    release(store, claimed.claim.leaseId, at(6.5));
    expect(recordDispatchSkips(store, skip, at(7), { observedSince })).toEqual([]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([]);
    expect(noteStalledDispatch(store, "builder-1", at(20), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toHaveLength(0);

    expect(recordDispatchSkips(store, skip, at(21), { observedSince: at(21) })).toEqual([expect.objectContaining({ taskRef, reason: "provider-unavailable" })]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([expect.objectContaining({ firstSeen: at(21).toISOString(), count: 1 })]);
  });

  test("withdrawing approval from an alerted task clears stalled and resolves the alert even with a busy builder", () => {
    const taskRef = fileApproved("t-withdrawn", t0);
    const busyRef = fileApproved("t-busy", t0);
    recordDispatchSkips(store, [{ taskRef, taskId: "t-withdrawn", reason: "provider-unavailable", detail: "signed out" }], t0);
    store.touchRunner("builder-1", at(11));
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toHaveLength(1);
    expect(assignmentOf(store, "t-withdrawn", at(11), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");

    propose(store, { taskId: "t-withdrawn", goal: "Deliver t-withdrawn v2", now: at(12) });
    expect(acquire(store, busyRef, "builder-1", { now: at(12), token: runnerToken }).ok).toBe(true);
    expect(store.getTask("t-withdrawn")?.state).toBe("queued");
    expect(assignmentOf(store, "t-withdrawn", at(12), { principal: "operator", repos: [repo] }, evidence)?.state).not.toBe("stalled");

    const wakeBefore = store.wakeSeq();
    store.touchRunner("builder-1", at(13));
    expect(noteStalledDispatch(store, "builder-1", at(13), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(taskRef)).toEqual([expect.objectContaining({ resolvedAt: at(13).toISOString() })]);
    expect(store.wakeSeq()).toBeGreaterThan(wakeBefore);
    expect(assignmentOf(store, "t-withdrawn", at(13), { principal: "operator", repos: [repo] }, evidence)?.state).not.toBe("stalled");
  });

  test("losing approval then reapproval leaves only the new episode alert open, and claim resolves it", () => {
    const taskRef = fileApproved("t-reapproved", t0);
    recordDispatchSkips(store, [{ taskRef, taskId: "t-reapproved", reason: "provider-unavailable", detail: "signed out" }], t0);
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toHaveLength(1);

    propose(store, { taskId: "t-reapproved", goal: "Deliver t-reapproved v2", now: at(12) });
    const reapproved = approve(store, "t-reapproved", "operator", at(13), store.getScope("t-reapproved")!.digest, approverToken);
    if (!reapproved.ok) throw Error(reapproved.reason);
    expect(assignmentOf(store, "t-reapproved", at(14), { principal: "operator", repos: [repo] }, evidence)?.state).not.toBe("stalled");

    expect(noteStalledDispatch(store, "builder-1", at(24), { repos: [repo] })).toEqual([
      expect.objectContaining({ taskRef, episodeStart: at(13).toISOString() }),
    ]);
    const open = stallNotifications(taskRef).filter(one => one.resolvedAt === null);
    expect(open).toEqual([expect.objectContaining({ dedupeKey: dispatchStalledKey(taskRef, at(13).toISOString()) })]);
    expect(stallNotifications(taskRef)).toEqual([
      expect.objectContaining({ dedupeKey: dispatchStalledKey(taskRef, t0.toISOString()), resolvedAt: at(24).toISOString() }),
      expect.objectContaining({ dedupeKey: dispatchStalledKey(taskRef, at(13).toISOString()), resolvedAt: null }),
    ]);
    expect(assignmentOf(store, "t-reapproved", at(24), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");

    expect(acquire(store, taskRef, "builder-1", { now: at(25), token: runnerToken }).ok).toBe(true);
    expect(stallNotifications(taskRef).filter(one => one.resolvedAt === null)).toEqual([]);
    expect(openStalledNotification(store, taskRef)).toBeNull();
  });

  test("claim racing between sweep selection and insert leaves no unresolved stall alert or wake", async () => {
    register(store, { name: "builder-2", host: "h2", capacity: 1, repos: [repo], now: t0, newToken: () => "tok-builder-2" });
    const taskRef = fileApproved("t-race", t0);
    recordDispatchSkips(store, [{ taskRef, taskId: "t-race", reason: "provider-unavailable", detail: "signed out" }], t0);
    expect(stalledDispatchTasks(store, at(11), { runner: "builder-1", repos: [repo] })).toHaveLength(1);

    const wakeBefore = store.wakeSeq();
    let seenCandidates = 0;
    const alerted = noteStalledDispatch(store, "builder-1", at(11), {
      repos: [repo],
      beforeEnqueue: candidates => {
        seenCandidates = candidates.length;
        const claimed = acquire(store, taskRef, "builder-2", { now: at(11), token: "tok-builder-2" });
        expect(claimed.ok).toBe(true);
      },
    });

    expect(seenCandidates).toBe(1);
    expect(alerted).toEqual([]);
    expect(dispatchSkipsFor(store, taskRef)).toEqual([]);
    expect(openStalledNotification(store, taskRef)).toBeNull();
    expect(stallNotifications(taskRef)).toHaveLength(0);
    expect(store.wakeSeq()).toBe(wakeBefore);
    await leadPass(at(11));
    expect(leadWakes).toHaveLength(0);

    const otherRef = fileApproved("t-race-after", t0);
    recordDispatchSkips(store, [{ taskRef: otherRef, taskId: "t-race-after", reason: "provider-unavailable", detail: "signed out" }], t0);
    expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toHaveLength(1);
    expect(openStalledNotification(store, otherRef)).not.toBeNull();

    const peer = openStore(dbFile);
    try {
      const peerClaim = acquire(peer, otherRef, "builder-1", { now: at(12), token: runnerToken });
      expect(peerClaim.ok).toBe(true);
    } finally {
      peer.close();
    }
    expect(openStalledNotification(store, otherRef)).toBeNull();
    expect(stallNotifications(otherRef)).toEqual([
      expect.objectContaining({ resolvedAt: at(12).toISOString() }),
    ]);
  });

  test("approved mirrored tasks (placed and NULL-repo) alert once past 10 min, wake the lead, and resolve on claim", async () => {
    store.saveGrant({
      repo,
      backend: "github-issues",
      paths: ["."],
      mutations: ["comment", "transition"],
      selector: "all",
      credentialScope: "fixture",
      observedByGit: true,
      grantedAt: t0.toISOString(),
      grantedBy: "operator",
      dispatch: true,
      remoteRepo: "acme/app",
      planeId: "plane-1",
    });

    const mirrorRef = fileApproved("gh-acme-app-42", t0);
    const established = store.establishMirror(
      {
        localTaskId: "gh-acme-app-42",
        backend: "github-issues",
        remoteRepo: "acme/app",
        remoteId: "42",
        provenance: "granted-all",
        establishedBy: "sync",
        syncGeneration: 0,
      },
      t0,
    );
    expect(established).toEqual({ ok: true });

    await leadPass(t0);
    expect(leadWakes).toHaveLength(0);

    const tick0 = await runTick(t0);
    expect(tick0.code).toBe(EXIT.refused);
    expect(dispatchSkipsFor(store, mirrorRef)).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskRef: mirrorRef, reason: "stale-mirror", firstSeen: t0.toISOString() })]),
    );

    expect(noteStalledDispatch(store, "builder-1", at(10), { repos: [repo] })).toEqual([]);
    const alerted = noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] });
    expect(alerted).toEqual([
      expect.objectContaining({ taskRef: mirrorRef, taskId: "gh-acme-app-42", repo, episodeStart: t0.toISOString() }),
    ]);
    expect(stallNotifications(mirrorRef)).toHaveLength(1);
    expect(assignmentOf(store, "gh-acme-app-42", at(11), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");

    await leadPass(at(11));
    await leadPass(at(11.5));
    expect(leadWakes).toHaveLength(1);
    expect(JSON.parse(leadWakes[0]!.context.split("\n")[1]!)).toEqual([
      expect.objectContaining({ task: "gh-acme-app-42", state: "stalled" }),
    ]);

    expect(noteStalledDispatch(store, "builder-1", at(12), { repos: [repo] })).toEqual([]);
    await leadPass(at(12));
    expect(stallNotifications(mirrorRef)).toHaveLength(1);
    expect(leadWakes).toHaveLength(1);

    const pass = store.openSyncPass("github-issues", "acme/app", at(13));
    store.closeSyncPass(pass.id, "complete", { candidates: 1, mirrored: 0 }, at(13));
    const claimed = acquire(store, mirrorRef, "builder-1", { now: at(13), token: runnerToken });
    expect(claimed.ok).toBe(true);
    expect(dispatchSkipsFor(store, mirrorRef)).toEqual([]);
    expect(openStalledNotification(store, mirrorRef)).toBeNull();
    expect(stallNotifications(mirrorRef)).toEqual([
      expect.objectContaining({ resolvedAt: at(13).toISOString() }),
    ]);
    expect(assignmentOf(store, "gh-acme-app-42", at(13), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("working");
    if (!claimed.ok) throw Error("unreachable");
    release(store, claimed.claim.leaseId, at(14));

    // NULL-repo mirror falls back to the single admitted watch repo, and skips when multiple repos are admitted.
    const unplacedMade = fileTaskProposal(store, { id: "gh-acme-app-99", title: "Unplaced mirror", filedVia: "cli", planning: "skip" }, at(15));
    if (!unplacedMade.ok) throw Error(unplacedMade.message);
    propose(store, { taskId: "gh-acme-app-99", goal: "Deliver gh-acme-app-99", now: at(15) });
    const unplacedApproved = approve(store, "gh-acme-app-99", "operator", at(15), store.getScope("gh-acme-app-99")!.digest, approverToken);
    if (!unplacedApproved.ok) throw Error(unplacedApproved.reason);
    const nullMirrorRef = store.refFor("built-in", "gh-acme-app-99").id;
    expect(store.refForId(nullMirrorRef)?.repo).toBeNull();
    expect(
      store.establishMirror(
        {
          localTaskId: "gh-acme-app-99",
          backend: "github-issues",
          remoteRepo: "acme/app",
          remoteId: "99",
          provenance: "granted-all",
          establishedBy: "sync",
          syncGeneration: 0,
        },
        at(15),
      ),
    ).toEqual({ ok: true });

    await runTick(at(15));
    expect(dispatchSkipsFor(store, nullMirrorRef)).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskRef: nullMirrorRef, reason: "dispatch-revoked" })]),
    );

    const secondRepo = join(root, "repo-2");
    mkdirSync(secondRepo);
    register(store, { name: "builder-multi", host: "h", capacity: 1, repos: [repo, secondRepo], now: at(15), newToken: () => "tok-multi" });
    expect(stalledDispatchTasks(store, at(26), { runner: "builder-multi", repos: [repo, secondRepo] })).toEqual([]);
    const nullAlerted = noteStalledDispatch(store, "builder-1", at(26), { repos: [repo] });
    expect(nullAlerted).toEqual([
      expect.objectContaining({ taskRef: nullMirrorRef, taskId: "gh-acme-app-99", repo, episodeStart: at(15).toISOString() }),
    ]);
    expect(stallNotifications(nullMirrorRef)).toHaveLength(1);
    expect(noteStalledDispatch(store, "builder-1", at(27), { repos: [repo] })).toEqual([]);
    expect(stallNotifications(nullMirrorRef)).toHaveLength(1);
    const unplacedAccess = { principal: "operator" as const, repos: [repo], includeUnplaced: true };
    expect(assignmentOf(store, "gh-acme-app-99", at(26), unplacedAccess, evidence)?.state).toBe("stalled");
    expect(assignmentOf(store, "gh-acme-app-99", at(27), unplacedAccess, evidence)?.state).toBe("stalled");
    expect(assignmentOf(store, "gh-acme-app-99", at(27), { ...unplacedAccess, repos: [repo, secondRepo] }, evidence)?.state).not.toBe("stalled");
    expect(assignmentOf(store, "gh-acme-app-99", at(27), { ...unplacedAccess, repos: null }, evidence)?.state).not.toBe("stalled");
  });

  describe("a long build of another task in the same tick", () => {
    const BUILD_MINUTES = 20;

    const fileSkippedApproved = (id: string, now: Date): number => {
      const made = fileTaskProposal(store, { id, title: `Task ${id}`, repo, filedVia: "cli", planning: "skip" }, now);
      if (!made.ok) throw Error(made.message);
      const taskRef = store.refFor("built-in", id).id;
      store.pinTaskAgent(taskRef, "codex", "gpt-5");
      propose(store, { taskId: id, goal: `Deliver ${id}`, now });
      const ok = approve(store, id, "operator", now, store.getScope(id)!.digest, approverToken);
      if (!ok.ok) throw Error(ok.reason);
      return taskRef;
    };

    const tickWithLongBuild = async (onBuild: () => void) => {
      clockNow = t0;
      store.touchRunner("builder-1", t0);
      const builds: number[] = [];
      const lines: string[] = [];
      const code = await runOperate(
        "tick",
        ["--runner", "builder-1", "--token", runnerToken, "--repo", repo, "--pool", pool, "--max", "2", "--json"],
        line => lines.push(line),
        {
          databaseFile: dbFile,
          clock: () => clockNow,
          agentRunner: async () => {
            builds.push(clockNow.getTime());
            onBuild();
            clockNow = at(BUILD_MINUTES);
            return { code: 0, stdout: JSON.stringify({ result: "Built it." }), stderr: "", timedOut: false, notFound: false };
          },
        },
      );
      return { code, lines, builds, envelope: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
    };

    const expectAlertOnFirstBeat = async (taskRef: number, taskId: string) => {
      const beat = at(BUILD_MINUTES);
      store.touchRunner("builder-1", beat);
      expect(store.liveClaimCount("builder-1", beat)).toBe(0);
      const seqBefore = store.wakeSeq();
      expect(noteStalledDispatch(store, "builder-1", beat, { repos: [repo] })).toEqual([
        expect.objectContaining({ taskRef, taskId, firstSeen: t0.toISOString(), reason: "provider-unavailable" }),
      ]);
      expect(store.wakeSeq()).toBeGreaterThan(seqBefore);
      expect(stallNotifications(taskRef)).toEqual([
        expect.objectContaining({ dedupeKey: dispatchStalledKey(taskRef, t0.toISOString()), pushClass: "attention", resolvedAt: null }),
      ]);
      expect(assignmentOf(store, taskId, beat, { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");
      await leadPass(beat);
      await leadPass(new Date(beat.getTime() + 20_000));
      expect(leadWakes).toHaveLength(1);
      expect(JSON.parse(leadWakes[0]!.context.split("\n")[1]!)).toEqual(
        expect.arrayContaining([expect.objectContaining({ task: taskId, state: "stalled" })]),
      );
      expect(noteStalledDispatch(store, "builder-1", at(BUILD_MINUTES + 1), { repos: [repo] })).toEqual([]);
      await leadPass(at(BUILD_MINUTES + 1));
      expect(stallNotifications(taskRef)).toHaveLength(1);
      expect(leadWakes).toHaveLength(1);

      const claimAt = at(BUILD_MINUTES + 2);
      store.touchRunner("builder-1", claimAt);
      const claimed = acquire(store, taskRef, "builder-1", { now: claimAt, token: runnerToken });
      expect(claimed.ok).toBe(true);
      expect(dispatchSkipsFor(store, taskRef)).toEqual([]);
      expect(openStalledNotification(store, taskRef)).toBeNull();
      expect(stallNotifications(taskRef)).toEqual([expect.objectContaining({ resolvedAt: claimAt.toISOString() })]);
      expect(assignmentOf(store, taskId, claimAt, { principal: "operator", repos: [repo] }, evidence)?.state).toBe("working");
    };

    beforeEach(() => {
      store.recordProviderReadiness("builder-1", [{ provider: "codex", state: "unavailable", reason: "not-signed-in", probe: "fixture" }], t0);
    });

    test("a skip seen before the build is on record during it and alerts on the first beat after it", async () => {
      const skippedRef = fileSkippedApproved("t-skipped", t0);
      fileApproved("t-built", t0);
      await leadPass(t0);
      expect(leadWakes).toHaveLength(0);

      let seenDuringBuild: ReturnType<typeof dispatchSkipsFor> | null = null;
      const tick = await tickWithLongBuild(() => { seenDuringBuild = dispatchSkipsFor(store, skippedRef); });
      expect(tick.builds).toEqual([t0.getTime()]);
      expect(seenDuringBuild).toEqual([
        expect.objectContaining({ taskRef: skippedRef, reason: "provider-unavailable", firstSeen: t0.toISOString(), lastSeen: t0.toISOString(), count: 1 }),
      ]);
      expect(dispatchSkipsFor(store, skippedRef)).toEqual([expect.objectContaining({ firstSeen: t0.toISOString(), count: 1 })]);
      expect(tick.envelope["newSkips"]).toEqual([expect.objectContaining({ taskRef: skippedRef, taskId: "t-skipped", reason: "provider-unavailable" })]);
      expect(newSkipLines(tick.lines)).toEqual([expect.stringContaining("skipped t-skipped (provider-unavailable:")]);

      await expectAlertOnFirstBeat(skippedRef, "t-skipped");
    });

    test("a task skipped after the build in ready order starts its episode when the ready set was read", async () => {
      fileApproved("t-built", t0);
      const skippedRef = fileSkippedApproved("t-skipped", t0);
      await leadPass(t0);
      expect(leadWakes).toHaveLength(0);

      let seenDuringBuild: ReturnType<typeof dispatchSkipsFor> | null = null;
      const tick = await tickWithLongBuild(() => { seenDuringBuild = dispatchSkipsFor(store, skippedRef); });
      expect(tick.builds).toEqual([t0.getTime()]);
      expect(seenDuringBuild).toEqual([]);
      expect(dispatchSkipsFor(store, skippedRef)).toEqual([
        expect.objectContaining({ reason: "provider-unavailable", firstSeen: t0.toISOString(), lastSeen: at(BUILD_MINUTES).toISOString(), count: 1 }),
      ]);
      expect(tick.envelope["newSkips"]).toEqual([expect.objectContaining({ taskRef: skippedRef, reason: "provider-unavailable" })]);

      await expectAlertOnFirstBeat(skippedRef, "t-skipped");
    });
  });

  describe("quota and fallback waits do not count as stalls", () => {
    test("a task waiting on provider-quota for over 10 min never stalls, even after the quota resets before claim", async () => {
      const taskRef = fileApproved("t-quota", t0);
      const reset = at(60);
      store.recordProviderLimits(
        {
          provider: "claude",
          plan: "max",
          windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: reset.toISOString(), reached: true }],
        },
        t0,
      );

      const first = await runTick(t0);
      expect(first.code).toBe(EXIT.refused);
      expect(first.envelope["newSkips"]).toEqual([
        expect.objectContaining({ taskRef, taskId: "t-quota", reason: "provider-quota" }),
      ]);
      expect(dispatchSkipsFor(store, taskRef)).toEqual([
        expect.objectContaining({ taskRef, reason: "provider-quota", firstSeen: t0.toISOString(), count: 1 }),
      ]);

      await runTick(at(11));
      store.touchRunner("builder-1", at(11));
      expect(stalledDispatchTasks(store, at(11), { runner: "builder-1", repos: [repo] })).toEqual([]);
      expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toEqual([]);
      expect(openStalledNotification(store, taskRef)).toBeNull();
      expect(assignmentOf(store, "t-quota", at(11), { principal: "operator", repos: [repo] }, evidence)?.state).not.toBe("stalled");

      // Once quota resets (before the next tick claims the task), the prior provider-quota skip row must not fire a stall alert.
      store.touchRunner("builder-1", at(61));
      expect(stalledDispatchTasks(store, at(61), { runner: "builder-1", repos: [repo] })).toEqual([]);
      expect(noteStalledDispatch(store, "builder-1", at(61), { repos: [repo] })).toEqual([]);
      expect(openStalledNotification(store, taskRef)).toBeNull();

      // Runner-scoped quota exhaustion behaves the same way.
      const runnerQuotaRef = fileApproved("t-runner-quota", t0);
      store.stampQuota({ runner: "builder-1", provider: "claude", scope: "sonnet", reason: "usage limit reached", resetAt: at(120) }, at(61));
      const second = await runTick(at(61));
      expect(second.envelope["newSkips"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ taskRef: runnerQuotaRef, taskId: "t-runner-quota", reason: "provider-quota" })]),
      );
      store.touchRunner("builder-1", at(75));
      expect(stalledDispatchTasks(store, at(75), { runner: "builder-1", repos: [repo] })).toEqual([]);
      expect(noteStalledDispatch(store, "builder-1", at(75), { repos: [repo] })).toEqual([]);
    });

    test("exhausted or withheld fallback chains do not stall, while a usable fallback hitting a real skip does", async () => {
      const reset = at(120);
      store.recordProviderLimits(
        {
          provider: "claude",
          plan: "max",
          windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: reset.toISOString(), reached: true }],
        },
        t0,
      );

      // Paid fallback with paid grant off: primary out of quota and fallback disallowed -> waits on quota, never stalls.
      expect(setFallbackChain(store, repo, [{ provider: "claude", model: "opus", authMode: "api-key" }], "operator", t0)).toEqual({ ok: true });
      const paidRef = fileApproved("t-paid-wait", t0);
      const paidTick = await runTick(t0);
      expect(paidTick.envelope["newSkips"]).toEqual([
        expect.objectContaining({ taskRef: paidRef, taskId: "t-paid-wait", reason: "provider-quota" }),
      ]);
      store.touchRunner("builder-1", at(15));
      expect(stalledDispatchTasks(store, at(15), { runner: "builder-1", repos: [repo] })).toEqual([]);
      expect(noteStalledDispatch(store, "builder-1", at(15), { repos: [repo] })).toEqual([]);

      // Plan fallback where BOTH primary and fallback are out of quota -> waits on quota, never stalls.
      expect(setFallbackChain(store, repo, [{ provider: "codex", model: "gpt-5", authMode: "subscription" }], "operator", t0)).toEqual({ ok: true });
      const planRef = fileApproved("t-plan-fb", t0);
      store.stampQuota({ runner: "builder-1", provider: "codex", scope: "gpt-5", reason: "usage limit reached", resetAt: reset }, t0);
      const bothOutTick = await runTick(t0);
      expect(bothOutTick.envelope["newSkips"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ taskRef: planRef, taskId: "t-plan-fb", reason: "provider-quota" })]),
      );
      store.touchRunner("builder-1", at(15));
      expect(stalledDispatchTasks(store, at(15), { runner: "builder-1", repos: [repo] })).toEqual([]);
      expect(noteStalledDispatch(store, "builder-1", at(15), { repos: [repo] })).toEqual([]);

      // Once the approved fallback has capacity again, a real skip on that fallback DOES stall after 10 min.
      store.clearQuota("builder-1", "codex", "gpt-5");
      store.recordProviderReadiness("builder-1", [{ provider: "codex", state: "unavailable", reason: "not-signed-in", probe: "fixture" }], at(15));
      const fbSkip = await runTick(at(15));
      expect(fbSkip.envelope["newSkips"]).toEqual(
        expect.arrayContaining([expect.objectContaining({ taskRef: planRef, taskId: "t-plan-fb", reason: "provider-unavailable" })]),
      );
      store.touchRunner("builder-1", at(26));
      expect(noteStalledDispatch(store, "builder-1", at(26), { repos: [repo] })).toEqual([
        expect.objectContaining({ taskRef: planRef, taskId: "t-plan-fb", reason: "provider-unavailable" }),
      ]);
    });

    test("entering a quota wait resolves an existing stall alert, while API-key tasks ignore subscription limits", async () => {
      const taskRef = fileApproved("t-mixed", t0);
      store.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unavailable", reason: "not-signed-in", probe: "fixture" }], t0);
      await runTick(t0);

      store.touchRunner("builder-1", at(11));
      expect(noteStalledDispatch(store, "builder-1", at(11), { repos: [repo] })).toEqual([
        expect.objectContaining({ taskRef, taskId: "t-mixed", reason: "provider-unavailable" }),
      ]);
      expect(currentStallNotification(store, taskRef, at(11), repo)).not.toBeNull();
      expect(assignmentOf(store, "t-mixed", at(11), { principal: "operator", repos: [repo] }, evidence)?.state).toBe("stalled");

      // Entering a subscription quota wait suspends the stall state and resolves the open stall alert.
      store.recordProviderLimits(
        {
          provider: "claude",
          plan: "max",
          windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: at(120).toISOString(), reached: true }],
        },
        at(12),
      );
      store.touchRunner("builder-1", at(12));
      expect(stalledDispatchTasks(store, at(12), { runner: "builder-1", repos: [repo] })).toEqual([]);
      expect(currentStallNotification(store, taskRef, at(12), repo)).toBeNull();
      expect(assignmentOf(store, "t-mixed", at(12), { principal: "operator", repos: [repo] }, evidence)?.state).not.toBe("stalled");
      expect(noteStalledDispatch(store, "builder-1", at(12), { repos: [repo] })).toEqual([]);
      expect(openStalledNotification(store, taskRef)).toBeNull();

      // Under API-key auth mode, subscription-only quota exhaustion does not mask a real stall.
      expect(setAuthMode("claude", "api-key")).toEqual({ ok: true });
      try {
        const apiRef = fileApproved("t-api-stall", at(12));
        await runTick(at(12));
        store.touchRunner("builder-1", at(23));
        expect(noteStalledDispatch(store, "builder-1", at(23), { repos: [repo] })).toEqual(
          expect.arrayContaining([expect.objectContaining({ taskRef: apiRef, taskId: "t-api-stall", reason: "provider-unavailable" })]),
        );
      } finally {
        setAuthMode("claude", "subscription");
      }
    });
  });
});

describe("schema v217 dispatch_skip migration", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function oldV216File(): string {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-skip-migration-"));
    dirs.push(dir);
    const file = join(dir, "orders.db");
    const raw = new DatabaseSync(file);
    raw.exec(v216Schema());
    expect(schemaShape(raw as never)).toBe(V216_SHAPE_SHA256);
    raw.exec("INSERT INTO schema_version (version) VALUES (216)");
    raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
    raw.close();
    return file;
  }

  test("v216 migrates cleanly to v217 with exact baseline shape and idempotent reopen", () => {
    const file = oldV216File();
    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      store.close();
    }
    const reopened = openStore(file);
    expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256);
    reopened.close();
  });

  test("a crash in dispatch-skip rolls back atomically and reopening resumes cleanly", () => {
    const file = oldV216File();
    expect(() => openStore(file, { migrationStep: step => { if (step === "dispatch-skip") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
    const raw = new DatabaseSync(file);
    expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -216 });
    expect(raw.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dispatch_skip'").get()).toBeUndefined();
    raw.close();

    const store = openStore(file);
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    store.close();
  });

  test("an unknown dispatch_skip shape refuses to open without discarding rows", () => {
    const file = oldV216File();
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE dispatch_skip (unexpected TEXT)");
    raw.exec("INSERT INTO dispatch_skip VALUES ('kept')");
    raw.close();
    expect(() => openStore(file)).toThrow(/dispatch_skip.*unknown shape/);
    const kept = new DatabaseSync(file);
    expect(kept.prepare("SELECT COUNT(*) AS n FROM dispatch_skip").get()?.["n"]).toBe(1);
    kept.close();
  });
});
