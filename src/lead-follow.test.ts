import { raceWrite } from "../test/writer-race.js";
import { assignmentOf } from "./assignment.js";
import { subscriptionCredentialKey } from "./converse.js";
import { historyFor } from "./lead.js";
import { displayLeadMessages, proposalsFor } from "./lead-display.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openStore, LEAD_FOLLOW_MESSAGE, UNREAD_LEAD_UPDATE_SQL, type ChatConfig, type Store } from "./store.js";
import { addApprover, approve, propose } from "./scope.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { leadChatOf } from "./engine-chat.js";
import { PersonalQueue, type LeadQueueClaim } from "./lead-queue.js";
import { register } from "./runner.js";
import { acquire, finalize } from "./claim.js";
import { tryStuckWorkAgain } from "./lead-unstick.js";
import { leadMay, tellAgent } from "./lead-may.js";
import { softStallOf } from "./lead-stuck.js";
import { executeLeadTool, type LeadToolContext } from "./lead-tools.js";
import { LEAD_DIRECTION_ACTION, leadSuggestionFor } from "./lead-try-again.js";
import { requestTaskStop } from "./task-control.js";
import { keepAgentWords } from "./task-source.js";
import { mintCoordinator } from "./coordinator.js";
import { ReadExecutor } from "./read-executor.js";
import { carryLeadFollow, configureLeadFollow, hasUnreadWorkerDoneReceipts, leadObservations, leadFollowStatus, recordLeadFollowFailure, runLeadFollowPass, startLeadFollowWake } from "./lead-follow.js";
import { disposeBuildOutcome } from "./dispose.js";
import { storeEvidence } from "./evidence.js";
import { latestWorkerDoneReceiptForRun, parseWorkerDoneReceipt, recordWorkerDoneReceipt, WORKER_DONE_ACTION } from "./worker-receipt.js";
import { sealVerificationReceipt } from "./verification-evidence.js";
import { ASSIGNMENT_STATUS_ACTION, LEAD_STALL_STATES, noteFollowStatus, parseAssignmentStatusEvent, syncAssignmentStatuses } from "./assignment-status.js";
import { assignmentInbox } from "./assignment-delivery.js";
import { recordCommitment } from "./lead-commitments.js";
import type { LeadTurnInput, LeadTurnOutcome } from "./lead.js";

describe("the built-in lead reads crew updates through the assignment inbox", () => {
  let root: string, repo: string, store: Store, who: VerifiedApprover, session: number, thread: number, token: string;
  const t0 = new Date("2026-10-11T12:00:00.000Z");
  const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
  let asked: { requestId: string; context: string; message?: string; effort?: string; session?: number; thread?: number }[] = [];
  let answer: "answered" | "refused" | "throws" | "failed" | "failed-shown" | "timeout" = "answered";

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "lead-follow-")));
    repo = join(root, "repo");
    mkdirSync(repo);
    store = openStore(join(root, "state.db"));
    for (const phase of ["build", "plan", "review"] as const) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", t0);
    register(store, { name: "builder-1", host: "h", capacity: 2, repos: [repo], now: t0, newToken: () => "tok-builder-1" });
    const added = addApprover(store, "operator", t0);
    if (!added.ok) throw Error("account");
    token = added.token;
    const verified = verifyApproverStanding(store, "operator", store.accountOf("operator")!.generation, [repo]);
    if (!verified.ok) throw Error("identity");
    who = verified.who;
    session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, t0);
    thread = store.openLeadThread(who.name, who.ceilingDigest, t0).thread.id;
    asked = [];
    answer = "answered";
    leadReadsRoutine = true;
  });
  afterEach(() => { store.close(); rmSync(root, { recursive: true, force: true }); });

  /** These tests drive the inbox with cancelled tasks, so the lead reads them; the folded ones turn it off. */
  let leadReadsRoutine = true;
  const follow = (now: Date) => {
    if (!configureLeadFollow(store, who, store.getLeadSession(session)!, store.getLeadThread(thread)!, true, now)) throw Error("follow");
  };
  /** A task with an approved scope: queued, which is working and asks nothing of the lead. */
  const file = (id: string, now: Date) => {
    const made = fileTaskProposal(store, { id, title: `Fix ${id}`, repo, filedVia: "cli", planning: "skip" }, now);
    if (!made.ok) throw Error(made.message);
    propose(store, { taskId: id, goal: `fix ${id}`, now });
    approve(store, id, "operator", now, store.getScope(id)!.digest, token);
  };
  /** A lead turn the fake model answers at once. */
  const runTurn = async (input: LeadTurnInput, during?: () => void): Promise<LeadTurnOutcome> => {
    asked.push({ requestId: input.requestId ?? "", context: input.alone ? JSON.stringify(input.alone.data(text => text, id => id)) : input.context ?? "", message: input.message, session: input.session.id, thread: input.thread.id, ...(input.effort === undefined ? {} : { effort: input.effort }) });
    if (answer === "throws") throw new Error("the provider broke at /Users/someone/private/path");
    if (answer === "refused") return { ok: false, refused: "concurrent", message: "The lead is offline." };
    const now = input.clock?.() ?? at(30);
    const opened = store.openLeadTurn({ approver: who.name, session: input.session.id, thread: input.thread.id, credentialKey: "fixture", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, now);
    if (!opened.ok) throw Error(opened.reason);
    const started = store.startLeadTurn(opened.id, now);
    if (!started.ok) throw Error("start");
    if (input.requestId) store.replay({ idempotencyKey: `mate-send:${input.session.id}:${input.requestId}`, actor: who.name, at: now }, "mate-send", () => ({ digest: "d".repeat(64), turn: opened.id }));
    during?.();
    if (answer === "timeout") {
      store.finalizeLeadTurn(opened.id, started.generation, { state: "failed", failureReason: "timeout", settledMicrousd: 0, tokensIn: 0, tokensOut: 0 }, now);
      return { ok: false, turn: opened.id, failed: "timeout", message: "Stopped.", unknownSpend: false };
    }
    if (answer === "failed" || answer === "failed-shown") {
      store.finalizeLeadTurn(opened.id, started.generation, {
        state: "failed", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, failureReason: "provider-error",
        ...(answer === "failed-shown" ? { message: { text: "Partial reply.", activity: "" } } : {}),
      }, now);
      return { ok: false, turn: opened.id, failed: "provider-error", message: "Provider failed.", unknownSpend: false };
    }
    store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Seen.", activity: "" } }, now);
    return { ok: true, turn: opened.id, reply: "Seen.", activity: "", proposals: 0, steps: 1, stoppedAtCap: false, settledMicrousd: 0 };
  };
  // The worker keeps beating while the lead follows (a one-minute liveness window): no update is about it going quiet.
  const pass = (now: Date, run = runTurn) => { store.touchRunner("builder-1", now); return runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => now,
    provider: () => ({ config: {} as ChatConfig, key: null }), runTurn: run }); };
  const followEvents = () => store.handle.prepare("SELECT task_id, json_extract(outcome, '$.assignment.state') AS state FROM action_ledger WHERE action = ? AND actor LIKE 'follow:%' ORDER BY id")
    .all(ASSIGNMENT_STATUS_ACTION).map(row => [row["task_id"], row["state"]]);
  const privateBatches = () => store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action LIKE 'lead batch:%' OR action LIKE 'lead update:%' OR action LIKE 'lead observed:%'").get()!["n"];

  const cancel = (id: string, now: Date) => {
    file(id, now);
    store.setTaskState(id, "cancelled", now);
  };
  const reopen = () => { store.close(); store = openStore(join(root, "state.db")); };
  const notifications = () => store.handle.prepare("SELECT recipient FROM notification WHERE dedupe_key LIKE 'lead-update:%' OR dedupe_key LIKE 'lead-step:%'").all();

  test("a competing writer delays neither the stale turn sweep nor delivery after observation", async () => {
    follow(t0);
    cancel("one", at(1));
    let observed = false;
    const scan = () => runLeadFollowPass({ store, repos: () => [repo], evidenceRoot: root, clock: () => at(1),
      provider: () => null, observe: async job => { observed = true; return leadObservations(store, job); } });
    const sweep = await raceWrite(store, () => expect(scan()).rejects.toMatchObject({ errcode: 5 }));
    const delivery = await raceWrite(store, async () => {
      const pending = scan();
      // A separate request on this same connection while the pass is suspended.
      expect(store.transact(() => store.handle.prepare("PRAGMA busy_timeout").get()?.["timeout"])).toBe(400);
      await pending;
    }, () => observed);
    expect.soft(sweep).toBeLessThan(250);
    expect.soft(delivery).toBeLessThan(250);
    expect(followEvents()).toEqual([]);
    await pass(at(1));
    expect(followEvents()).toEqual([["one", "cancelled"]]);
  });

  describe("routine updates", () => {
    const said = () => store.listLeadMessages(thread, 20).filter(one => one.role === "assistant");
    const acked = () => Number(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE action LIKE 'assignment delivery acknowledged:%'").get()!["n"]);
    beforeEach(() => { leadReadsRoutine = false; });

    test("a page that only reports endings is one folded line, with no lead turn and one acknowledgement", async () => {
      follow(t0);
      cancel("one", at(1)); cancel("two", at(1));
      await pass(at(1));
      await pass(at(4));
      expect(asked).toEqual([]);
      expect(said()).toHaveLength(1);
      expect(said()[0]).toMatchObject({ turn: null, activity: "Automatic update", text: "Fix one — cancelled\nFix two — cancelled" });
      expect(JSON.parse(said()[0]!.work!)).toEqual({ v: 1, ms: 0, parts: [], fold: "2 tasks cancelled" });
      expect(acked()).toBe(1);
      reopen();
      await pass(at(6));
      expect(said()).toHaveLength(1);
    });

    test("one update that needs someone keeps the whole page with the lead", async () => {
      follow(t0);
      cancel("quiet", at(1));
      await pass(at(1));
      file("urgent", at(2));
      store.setTaskState("urgent", "failed", at(2));
      await pass(at(2));
      await pass(at(3));
      expect(asked).toHaveLength(1);
      expect((JSON.parse(asked[0]!.context.split("\n")[1]!) as { task: string }[]).map(one => one.task).sort()).toEqual(["quiet", "urgent"]);
      expect(said().some(one => one.work !== undefined && one.work.includes("fold"))).toBe(false);
    });

    test("the line and the acknowledgement are one write: a crash between them leaves neither, and the next pass says it once", async () => {
      follow(t0);
      cancel("one", at(1));
      await pass(at(1));
      const real = store.appendLeadMessage.bind(store);
      store.appendLeadMessage = () => { throw new Error("the disk went away"); };
      await pass(at(4)).catch(() => undefined);
      expect(acked()).toBe(0);
      store.appendLeadMessage = real;
      reopen();
      await pass(at(6));
      expect(said().filter(one => one.work?.includes("fold"))).toHaveLength(1);
      expect(acked()).toBe(1);
    });

    test("it never folds away an earlier update that still holds a card", async () => {
      follow(t0);
      const opened = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "fixture", reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, at(1));
      if (!opened.ok) throw Error(opened.reason);
      const started = store.startLeadTurn(opened.id, at(1));
      if (!started.ok) throw Error("start");
      store.draftLeadProposal({ thread, turn: opened.id, kind: "hold", payload: { task: "one" }, ceilingDigest: who.ceilingDigest }, at(1));
      store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "This needs you.", activity: "Automatic update · 1 task" } }, at(1));
      cancel("later", at(2));
      await pass(at(2));
      await pass(at(5));
      const shown = displayLeadMessages(store.listLeadMessages(thread, 20));
      expect(shown.map(one => [one.text, one.earlierUpdate ?? false])).toEqual([["This needs you.", false], ["Fix later — cancelled", false]]);
      expect(proposalsFor(shown[0]!, store.listLeadProposals(thread))).toHaveLength(1);
    });
  });

  test("ten updates wait for two quiet minutes across restart, with one turn and no cancellation alert", async () => {
    follow(t0);
    for (let i = 0; i < 10; i++) cancel("burst-" + i, at(1));
    await pass(at(1));
    reopen();
    await pass(at(2.99));
    expect(asked).toHaveLength(0);
    await pass(at(3));
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toHaveLength(10);
    expect(notifications()).toHaveLength(0);
  });

  test("a steady trickle across page boundaries lands once at ten minutes", async () => {
    follow(t0);
    for (let i = 0; i <= 21; i++) {
      cancel("steady-" + i, at(1 + i / 2));
      await pass(at(1 + i / 2));
      expect(asked).toHaveLength(i < 20 ? 0 : 1);
    }
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toHaveLength(21);
  });

  test("a burst past the limit splits into bounded updates and loses nothing", async () => {
    follow(t0);
    for (let i = 0; i < 45; i++) cancel("many-" + i, at(1));
    await pass(at(1));
    for (let i = 0; i < 6; i++) await pass(at(3 + i));
    const sizes = asked.map(one => (JSON.parse(one.context.split("\n")[1]!) as { task: string }[]));
    expect(sizes.map(one => one.length)).toEqual([40, 5]);
    expect(new Set(sizes.flat().map(one => one.task)).size).toBe(45);
  });

  const crewSession = (onFirst?: (now: Date) => void) => {
    session = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation,
      credentialKey: subscriptionCredentialKey("claude-subscription"), ceilingMicrousd: 0, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, t0);
    follow(t0);
    const prompts: string[] = [];
    const check = (now: Date) => {
      store.touchRunner("builder-1", now);
      return runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => now,
        provider: () => ({ config: { provider: "claude-subscription", model: "opus", dailyTurns: 50, weeklyCeilingMicrousd: 0,
          priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: t0.toISOString(), updatedBy: "operator" }, key: null }),
        subscriptionRunner: async request => {
          prompts.push(request.history.filter(m => m.role === "operator").at(-1)?.text ?? "");
          if (prompts.length === 1) onFirst?.(now);
          return { ok: true, answer: { calls: [], text: "Nothing needs you right now.", tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
        },
      });
    };
    return { prompts, check };
  };

  test("the actual crew turn keeps its task handle, and a title-only change makes no second post or alert", async () => {
    const id = "build-repo-guard", { prompts, check } = crewSession();
    file(id, at(1));
    store.setTaskState(id, "failed", at(1));
    await check(at(1));
    await check(at(2));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('"task":"build-repo-guard","active":"build-repo-guard"');
    expect(prompts[0]).toContain('"title":"Fix build-[path]-guard"');
    const posted = store.listLeadMessages(thread, 10);
    expect(posted).toHaveLength(2);
    expect(notifications()).toHaveLength(1);
    store.handle.prepare("UPDATE task SET title=?, updated_at=? WHERE id=?").run("A new title", at(3).toISOString(), id);
    await check(at(3));
    await check(at(4));
    expect(prompts).toHaveLength(2);
    expect(store.listLeadMessages(thread, 10)).toEqual(posted);
    expect(notifications()).toHaveLength(1);
  });

  test.each(["before posting", "after posting", "twice in a batch"] as const)(
    "a second stop %s survives inbox coalescing and posts even when the prior reply was still running", async timing => {
      const task = "repeated-stop";
      const { check, prompts } = crewSession(now => {
        if (timing === "twice in a batch") return;
        const first = store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id=? AND action=? ORDER BY id DESC LIMIT 1")
          .get(task, ASSIGNMENT_STATUS_ACTION)!;
        const prior = parseAssignmentStatusEvent(String(first["outcome"]))!.assignment;
        const stopped = { ...assignmentOf(store, task, now, { principal: "operator", repos: [repo] })!,
          state: "stalled" as const, detail: prior.detail };
        noteFollowStatus(store, grantId(), { ...stopped, state: "working" }, now);
        if (timing === "before posting") noteFollowStatus(store, grantId(), stopped, now);
      });
      file(task, at(1));
      store.setTaskState(task, "failed", at(1));
      await check(at(1));
      await check(at(2));
      expect(prompts).toHaveLength(1);
      if (timing === "twice in a batch") {
        const stopped = assignmentOf(store, task, at(3), { principal: "operator", repos: [repo] })!;
        noteFollowStatus(store, grantId(), { ...stopped, state: "working" }, at(3));
        noteFollowStatus(store, grantId(), { ...stopped, state: "stalled", title: "Other title" }, at(3));
      }
      await check(at(3));
      await check(at(4));
      expect(followEvents().map(row => row[1])).toEqual(timing === "twice in a batch"
        ? ["stalled", "working", "stalled", "stalled"] : ["stalled", "working", "stalled"]);
      expect(prompts).toHaveLength(2);
      expect(store.listLeadMessages(thread, 10).filter(row => row.role === "assistant")).toHaveLength(2);
      expect(notifications()).toHaveLength(2);
    },
  );

  test("a stall takes the backlog at twenty seconds, urgent first, with one alert", async () => {
    follow(t0);
    cancel("quiet", at(1));
    await pass(at(1));
    file("urgent", at(2));
    store.setTaskState("urgent", "failed", at(2));
    await pass(at(2));
    await pass(new Date(at(2).getTime() + 19_999));
    expect(asked).toHaveLength(0);
    await pass(new Date(at(2).getTime() + 20_000));
    await pass(at(5));
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toMatchObject([{ task: "urgent" }, { task: "quiet" }]);
    expect(notifications()).toEqual([{ recipient: who.name }]);
  });

  test("a waking state that changes and reverts produces no second turn", async () => {
    follow(t0);
    cancel("revert", at(1));
    await pass(at(1));
    await pass(at(3));
    store.setTaskState("revert", "failed", at(4));
    await pass(at(4));
    store.setTaskState("revert", "cancelled", at(4.1));
    await pass(at(4.1));
    await pass(at(7));
    expect(followEvents().map(row => row[1])).toEqual(["cancelled", "stalled", "cancelled"]);
    expect(asked).toHaveLength(1);
  });

  test("a saved automatic reply awaiting acknowledgement holds its page while the next burst collects", async () => {
    follow(t0);
    cancel("in-flight", at(1));
    await pass(at(1));
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(3),
      provider: () => ({ config: {} as ChatConfig, key: null }), runTurn: async input => {
        const first = await runTurn(input);
        // Simulate a second pass after the answer was saved, before its caller acknowledged the page.
        cancel("next-a", at(3.1));
        cancel("next-b", at(3.2));
        await pass(at(3.2));
        expect(asked).toHaveLength(1);
        return first;
      } });
    await pass(at(5.2));
    expect(asked).toHaveLength(2);
    expect(JSON.parse(asked[1]!.context.split("\n")[1]!).map((item: { task: string }) => item.task)).toEqual(["next-a", "next-b"]);
  });

  test("an automatic reply keeps the normal wait for the database, so a busy moment never loses it", async () => {
    follow(t0);
    cancel("busy", at(1));
    await pass(at(1));
    let waited = 0;
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(3),
      provider: () => ({ config: {} as ChatConfig, key: null }), runTurn: async input => {
        await Promise.resolve();
        waited = await raceWrite(store, async () => { expect(() => store.transact(() => {})).toThrow(); });
        return runTurn(input);
      } });
    // raceWrite allows a normal write 400 ms; background work gives up after 25.
    expect(waited).toBeGreaterThan(300);
  });

  test("a change that lands before the reply is admitted is still reported", async () => {
    follow(t0);
    cancel("early", at(1));
    await pass(at(1));
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(3),
      provider: () => ({ config: {} as ChatConfig, key: null }), runTurn: async input => {
        // The page is issued but its request isn't saved yet: a second pass must not stretch it.
        cancel("late", at(3));
        await pass(at(3));
        return runTurn(input);
      } });
    await pass(at(6));
    await pass(at(9));
    expect(asked.map(one => (JSON.parse(one.context.split("\n")[1]!) as { task: string }[]).map(item => item.task))).toEqual([["early"], ["late"]]);
  });

  test("a stopped batch reopens once with changes received before the retry", async () => {
    follow(t0);
    cancel("before", at(1));
    await pass(at(1));
    answer = "timeout";
    await pass(at(3));
    expect(store.handle.prepare("SELECT id FROM action_ledger WHERE action LIKE 'assignment delivery acknowledged:%'").all()).toHaveLength(0);
    reopen();
    cancel("after", at(4));
    answer = "answered";
    await pass(at(4));
    await pass(at(7));
    expect(asked).toHaveLength(2);
    expect(JSON.parse(asked[1]!.context.split("\n")[1]!)).toMatchObject([{ task: "before" }, { task: "after" }]);
  });

  test("a new question wakes the whole batch after twenty seconds", async () => {
    follow(t0);
    cancel("finished-first", at(1));
    await pass(at(1));
    file("question", at(2));
    const ref = store.refFor("built-in", "question");
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw Error("route");
    const run = store.startRun({ taskRef: ref.id, leaseId: "ask", runner: "builder-1",
      branch: "question", worktree: "/pool/question", route: authority.stamp, now: at(2) });
    store.saveDecision({ run, urgency: "blocking", recap: "Two options", question: "Which format?",
      options: ["CSV", "JSON"].map(id => ({ id, label: id, consequence: "Export " + id, reversible: true })), recommendation: "CSV" }, at(2));
    await pass(at(2));
    expect(asked).toHaveLength(0);
    await pass(new Date(at(2).getTime() + 20_000));
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toMatchObject([{ task: "question", state: "needs-decision" }, { task: "finished-first" }]);
  });

  test("unread updates carry a pending card once and stay folded after reading", () => {
    const opened = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "fixture", reservedMicrousd: 0,
      dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, t0);
    if (!opened.ok) throw Error(opened.reason);
    const started = store.startLeadTurn(opened.id, t0);
    if (!started.ok) throw Error("start");
    const id = store.draftLeadProposal({ thread, turn: opened.id, kind: "task", payload: { title: "Fix checkout", goal: "Restore checkout", repo }, ceilingDigest: who.ceilingDigest }, t0);
    store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0,
      message: { text: "Checkout needs you.", activity: "Automatic update · 1 task" } }, at(1));
    const add = (minute: number) => store.appendLeadMessage({ thread, turn: null, role: "assistant", text: "Ready.", activity: "Automatic update · 2 tasks" }, at(minute));
    add(2);
    const seen = add(3);
    store.handle.prepare("INSERT INTO thread_read(thread_key,account,last_read_key,last_read_at,updated_at) VALUES (?,?,?,?,?)")
      .run("lead:" + thread, who.name, "lm:" + seen, at(3).toISOString(), at(3).toISOString());
    const plan = store.handle.prepare("EXPLAIN QUERY PLAN " + UNREAD_LEAD_UPDATE_SQL).all(thread);
    expect(plan.map(row => row["detail"])).toContainEqual(expect.stringMatching(/lead_message_thread_created .*created_at>/));
    add(4);
    const result = leadChatOf({ room: "lead", session, leadName: "Lead", canSend: true, problem: null, project: null,
      messages: store.listLeadMessages(thread, 20), proposals: store.listLeadProposals(thread), decisions: new Map(), pending: null, ask: null, asks: new Map() });
    expect(result.messages.map(row => row.earlierUpdate)).toEqual([true, true, undefined, undefined]);
    expect(result.messages.map(row => row.cards.map(card => card.id))).toEqual([[], [], [id], []]);
    expect(result.messages[2]?.updateTitle).toBe("Automatic update · 2 tasks");
    const short = leadChatOf({ room: "lead", session, leadName: "Lead", canSend: true, problem: null, project: null,
      messages: store.listLeadMessages(thread, 2), proposals: store.listLeadProposals(thread), decisions: new Map(), pending: null, ask: null, asks: new Map() });
    expect(short.messages.map(row => row.cards.map(card => card.id))).toEqual([[id], []]);
  });

  test("a cancelled task reaches the lead, as one saved page acknowledged after the turn", async () => {
    follow(t0);
    file("login", at(1));
    await pass(at(2));
    store.setTaskState("login", "cancelled", at(3));
    await pass(at(4));
    await pass(at(6));

    expect(asked).toHaveLength(1);
    expect(asked[0]!.effort).toBe("low");
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toEqual([expect.objectContaining({ task: "login", state: "cancelled" })]);
    expect(leadFollowStatus(store, who.name).detail).toBe("Crew updates handled.");
    // The page was acknowledged: the next pass finds nothing new and runs no turn.
    await pass(at(7));
    expect(asked).toHaveLength(1);
    // The status events ride the shared stream; the lead's private batches are gone.
    expect(followEvents().at(-1)).toEqual(["login", "cancelled"]);
    expect(privateBatches()).toBe(0);
  });

  test("crew changes wait behind a running turn and its queued question, then arrive together", async () => {
    follow(t0);
    const opened = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "fixture", reservedMicrousd: 0,
      dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, t0);
    if (!opened.ok) throw Error(opened.reason);
    const started = store.startLeadTurn(opened.id, t0);
    if (!started.ok) throw Error("start");
    const queue = new PersonalQueue(store);
    const sent = queue.sendOrQueue({ approver: who.name, approverGeneration: who.generation, session, thread,
      ceilingDigest: who.ceilingDigest, text: "What changed?", context: null, requestId: "a".repeat(32) }, t0);
    if (sent.kind !== "queued") throw Error("queue");
    file("first", at(1));
    store.setTaskState("first", "cancelled", at(1));
    await pass(at(1));
    store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 1, tokensOut: 1,
      message: { text: "Seen.", activity: "" } }, at(1));
    await pass(at(2));
    expect(asked).toHaveLength(0);
    file("second", at(3));
    store.setTaskState("second", "cancelled", at(3));
    expect(queue.remove(who.name, sent.row.message, at(3))).toBe("removed");
    await pass(at(4));
    await pass(at(6));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.context).toContain("first");
    expect(asked[0]!.context).toContain("second");
  });

  test.each([true, false])("stuck work goes to the lead first, and to the person only if it still needs them (lead tried: %s)", async tries => {
    follow(t0);
    file("stuck", at(1));
    const ref = store.lookupRef("stuck")!;
    for (const [index, minute] of [2, 12, 32].entries()) {
      const leaseId = `stuck-${index}`, now = at(minute);
      store.touchRunner("builder-1", now);
      if (!acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now, ttlMs: 60 * 60_000, newLeaseId: () => leaseId }).ok) throw Error("claim");
      const authority = store.routeAuthorityFor(ref.id, "builder");
      if (!authority?.ok) throw Error("route");
      const runId = store.startRun({ taskRef: ref.id, leaseId, runner: "builder-1", branch: "so/stuck", worktree: "/pool/stuck", route: authority.stamp, now });
      finalize(store, leaseId, { kind: "failure", runId, taskId: "stuck", failureClass: "unknown", message: "boom", worktree: "/pool/stuck", now });
    }
    const turn = async (input: LeadTurnInput) => {
      const done = await runTurn(input);
      if (tries) expect(tryStuckWorkAgain(store, who, "stuck", "Run the checks from the api folder.", input.clock!())).toMatchObject({ ok: true });
      return done;
    };
    for (const minute of [33, 36, 37]) {
      store.touchRunner("builder-1", at(minute));
      await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(minute), provider: () => ({ config: {} as ChatConfig, key: null }), runTurn: turn });
    }
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.context)).toMatchObject({ person: null, happened: "Needs a retry: The attempt stopped unexpectedly.", task: { id: "stuck" } });
    expect(store.getTask("stuck")!.state).toBe(tries ? "queued" : "failed");
    expect(notifications()).toHaveLength(tries ? 0 : 1);
  });

  test("each stuck task gets a step of its own, and one that couldn't start is asked again", async () => {
    follow(t0);
    for (const id of ["mine", "theirs"]) file(id, at(1));
    keepAgentWords(store, "theirs", at(1));
    for (const [index, minute] of [2, 12, 32].entries()) for (const id of ["mine", "theirs"]) {
      const ref = store.lookupRef(id)!, leaseId = `${id}-${index}`, now = at(minute);
      store.touchRunner("builder-1", now);
      if (!acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now, ttlMs: 60 * 60_000, newLeaseId: () => leaseId }).ok) throw Error("claim");
      const authority = store.routeAuthorityFor(ref.id, "builder");
      if (!authority?.ok) throw Error("route");
      const runId = store.startRun({ taskRef: ref.id, leaseId, runner: "builder-1", branch: `so/${id}`, worktree: `/pool/${id}`, route: authority.stamp, now });
      finalize(store, leaseId, { kind: "failure", runId, taskId: id, failureClass: "unknown", message: "boom", worktree: `/pool/${id}`, now });
    }
    const about: (readonly string[] | undefined)[] = [];
    const turn = (input: LeadTurnInput) => { about.push(input.updateTasks); answer = about.length === 2 ? "refused" : "answered"; return runTurn(input); };
    for (const minute of [33, 36, 37, 38]) await pass(at(minute), turn);
    expect(about).toEqual([["mine"], ["theirs"], ["theirs"]]);
    expect(asked[0]!.context).not.toContain("theirs");
    expect(asked[2]!.context).not.toContain("mine");
    expect(notifications(), "The lead did nothing about either").toHaveLength(2);
  });

  /** A task whose agent works now. */
  const start = (id: string, minute: number) => {
    file(id, at(minute));
    const ref = store.lookupRef(id)!;
    store.touchRunner("builder-1", at(minute));
    if (!acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now: at(minute), ttlMs: 120 * 60_000, newLeaseId: () => `${id}-1` }).ok) throw Error("claim");
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw Error("route");
    const run = store.startRun({ taskRef: ref.id, leaseId: `${id}-1`, runner: "builder-1", branch: `so/${id}`, worktree: `/pool/${id}`, route: authority.stamp, now: at(minute) });
    store.handle.prepare("UPDATE run SET attempt_key='a' WHERE id=?").run(run);
    store.handle.prepare("INSERT INTO agent_now (task_ref,run,attempt_key,state,state_at,transcript_at) VALUES (?,?,'a','busy',?,?)").run(ref.id, run, at(minute).toISOString(), at(minute).toISOString());
    return { ref: ref.id, run };
  };
  const quiet = (run: number, minute: number | null) => store.handle.prepare("UPDATE agent_now SET stuck_at=? WHERE run=?").run(minute === null ? null : at(minute).toISOString(), run);

  test("an agent gone quiet wakes the lead each time, three times without progress, and the person after two directions", async () => {
    follow(t0);
    const { run } = start("busy", 1);
    for (const minute of [2, 5]) await pass(at(minute));
    expect(asked).toHaveLength(0);
    const digest = store.getScope("busy")!.digest;
    for (const [n, minute] of [10, 20, 30, 40].entries()) {
      quiet(run, minute);
      for (const later of [1, 4, 6]) await pass(at(minute + later));
      expect(asked).toHaveLength(Math.min(n + 1, 3));
      if (n < 2) {
        expect(asked[n]!.context).toContain(`Gone quiet: attempt ${run} has shown nothing new since ${at(minute).toISOString()}.`);
        expect(notifications(), "Nothing for the person while the lead can still say something").toHaveLength(0);
        store.recordAction({ at: at(minute + 7).toISOString(), actor: "lead for operator", repo, taskId: "busy", runId: run, action: LEAD_DIRECTION_ACTION, outcome: digest, source: "work" });
      }
      quiet(run, null);
      await pass(at(minute + 8));
    }
    expect(notifications()).toHaveLength(1);
    // Progress starts the count again.
    store.handle.prepare("UPDATE agent_now SET diff_files=2, diff_at=? WHERE run=?").run(at(49).toISOString(), run);
    quiet(run, 50);
    for (const minute of [51, 54, 55]) await pass(at(minute));
    expect(asked).toHaveLength(4);
    expect(notifications()).toHaveLength(1);
  });

  test("an agent a person paused or stopped, or that waits for an answer, isn't taken for a quiet one", async () => {
    const { ref, run } = start("busy", 1);
    quiet(run, 2);
    const held = () => softStallOf(store, "busy", "busy", "follow:1", at(3));
    expect(held()).toContain("Gone quiet: ");
    store.handle.prepare("INSERT INTO agent_question (run,task_ref,attempt_key,key,question,asked_at) VALUES (?,?,'a','q','Which parser?',?)").run(run, ref, at(2).toISOString());
    expect(held()).toBeNull();
    store.handle.prepare("DELETE FROM agent_question").run();
    if (!requestTaskStop(store, { taskId: "busy", runId: run, by: "operator", via: "web" }, at(3)).ok) throw Error("stop");
    expect(held()).toBeNull();
  });

  test("the same failure twice wakes the lead once, before the third try", async () => {
    follow(t0);
    file("again", at(1));
    const ref = store.lookupRef("again")!, attempts: number[] = [];
    for (const [index, minute] of [2, 12].entries()) {
      store.touchRunner("builder-1", at(minute));
      if (!acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now: at(minute), ttlMs: 60 * 60_000, newLeaseId: () => `again-${index}` }).ok) throw Error("claim");
      const authority = store.routeAuthorityFor(ref.id, "builder");
      if (!authority?.ok) throw Error("route");
      const runId = store.startRun({ taskRef: ref.id, leaseId: `again-${index}`, runner: "builder-1", branch: "so/again", worktree: "/pool/again", route: authority.stamp, now: at(minute) });
      attempts.push(runId);
      finalize(store, `again-${index}`, { kind: "failure", runId, taskId: "again", failureClass: "unknown", message: "boom", worktree: "/pool/again", now: at(minute) });
      for (const later of [1, 4, 5]) await pass(at(minute + later));
      expect(asked).toHaveLength(index);
    }
    expect(asked[0]!.context).toContain(`Attempts ${attempts[0]} and ${attempts[1]}.`);
    expect(asked[0]!.context).toContain("The same failure twice: ");
    for (const minute of [18, 22]) await pass(at(minute));
    expect(asked).toHaveLength(1);
    expect(notifications()).toHaveLength(0);
  });

  test("in the person's own reply the lead may try stopped work again once, and none of its words go with it", () => {
    file("stuck", at(1));
    const ref = store.lookupRef("stuck")!;
    for (const [index, minute] of [2, 12, 32].entries()) {
      store.touchRunner("builder-1", at(minute));
      if (!acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now: at(minute), ttlMs: 60 * 60_000, newLeaseId: () => `stuck-${index}` }).ok) throw Error("claim");
      const authority = store.routeAuthorityFor(ref.id, "builder");
      if (!authority?.ok) throw Error("route");
      const runId = store.startRun({ taskRef: ref.id, leaseId: `stuck-${index}`, runner: "builder-1", branch: "so/stuck", worktree: "/pool/stuck", route: authority.stamp, now: at(minute) });
      finalize(store, `stuck-${index}`, { kind: "failure", runId, taskId: "stuck", failureClass: "unknown", message: "boom", worktree: "/pool/stuck", now: at(minute) });
    }
    const again = (more: Partial<LeadToolContext>) => executeLeadTool({ store, who, now: at(33), step: 1, readDecisions: new Map(), draft: () => 1, ...more } as LeadToolContext, "try_stuck_again", { task: "stuck" });
    expect(again({})).toMatchObject({ ok: false });
    store.setApprovalRules(repo, { notRequester: false, protectProject: true, protectedPaths: [] }, "operator", at(33));
    expect(again({ retriesStuck: true })).toMatchObject({ ok: true, body: { proposal: 1, awaiting: "confirmation" } });
    expect(tryStuckWorkAgain(store, who, "stuck", null, at(33))).toMatchObject({ ok: false, message: expect.stringContaining("waiting for the person") });
    expect(store.getTask("stuck")!.state).toBe("failed");
    store.setApprovalRules(repo, { notRequester: false, protectProject: false, protectedPaths: [] }, "operator", at(33));
    expect(again({ retriesStuck: true })).toMatchObject({ ok: true, body: { proposal: 1 } });
    expect(store.getTask("stuck")!.state).toBe("failed");
    expect(tryStuckWorkAgain(store, who, "stuck", null, at(33))).toMatchObject({ ok: true, said: "It's queued for one more try." });
    expect(store.getTask("stuck")!.state).toBe("queued");
    expect(leadSuggestionFor(store, "stuck", store.getScope("stuck")!.digest)).toBeNull();
    expect(tryStuckWorkAgain(store, who, "stuck", null, at(33))).toMatchObject({ ok: false });
  });

  test("the Lead's own direction to a running agent never wakes it again", async () => {
    follow(t0);
    file("busy", at(1));
    const ref = store.lookupRef("busy")!;
    store.touchRunner("builder-1", at(2));
    if (!acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now: at(2), ttlMs: 60 * 60_000, newLeaseId: () => "busy-1" }).ok) throw Error("claim");
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw Error("route");
    const run = store.startRun({ taskRef: ref.id, leaseId: "busy-1", runner: "builder-1", branch: "so/busy", worktree: "/pool/busy", route: authority.stamp, now: at(2) });
    await pass(at(3));
    await pass(at(6));
    const before = [asked.length, followEvents().length];
    const may = leadMay(store, who.name, who.repos, "busy", at(7));
    if (!may.ok) throw Error(may.why);
    expect(store.transact(() => tellAgent(store, who.name, may, { task: "busy", turn: 0, draft: 0, note: "Use the shared parser.", why: "It failed twice.", words: "lead" }, at(7)))).toEqual({ ok: true, said: "Told Claude: Use the shared parser.\nWhy: It failed twice." });
    expect(store.listSteerNotes(ref.id)).toHaveLength(1);
    expect(store.getRun(run)!.outcome).toBeNull();
    await pass(at(8));
    await pass(at(12));
    expect([asked.length, followEvents().length]).toEqual(before);
  });

  test("old failures are baselines, a newly failed task still reaches the person", async () => {
    file("old-failure", at(-10));
    const ref = store.lookupRef("old-failure")!;
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw Error("route");
    const runId = store.startRun({ taskRef: ref.id, leaseId: "old-lease", runner: "builder-1", branch: "so/old-failure",
      worktree: "/pool/old-failure", route: authority.stamp, now: at(-6) });
    store.finishRun(runId, { outcome: "failed", reason: "interrupted", now: at(-5) });
    store.setTaskState("old-failure", "failed", at(-5));
    follow(t0);
    recordWorkerDoneReceipt(store, { taskId: "old-failure", runId, repo, outcome: "failed", files: [],
      checks: { status: "failed", exitCode: 1, command: null }, head: null }, at(1));
    expect(hasUnreadWorkerDoneReceipts(store)).toBe(true);
    await pass(at(1));
    expect(asked).toHaveLength(0);
    file("new-failure", at(2));
    store.setTaskState("new-failure", "failed", at(3));
    await pass(at(4));
    await pass(at(4.5));
    expect(asked).toHaveLength(1);
    expect(asked[0]?.context).toContain("new-failure");
    expect(asked[0]?.context).not.toContain("old-failure");
  });

  test("work that has not moved since crew updates were turned on is only a baseline", async () => {
    file("old", at(-10));
    store.setTaskState("old", "cancelled", at(-5));
    follow(t0);
    await pass(at(1));
    expect(asked).toEqual([]);
    expect(followEvents()).toEqual([]);
  });

  test("a scan takes the write lock only for a root whose status changed, never around the whole page", async () => {
    for (let i = 0; i < 12; i++) file(`t${i}`, at(-10));
    follow(t0);
    await pass(at(1));
    const count = () => Number(store.handle.prepare("SELECT COUNT(*) AS n FROM action_ledger WHERE actor LIKE 'follow:%'").get()!["n"]);
    const original = store.transact.bind(store), getTask = store.getTask.bind(store);
    let inside = false, projectedInside = 0, projected = 0, mostInOne = 0;
    store.transact = (<T>(body: () => T): T => {
      if (inside) return original(body);
      const before = count();
      inside = true;
      try { return original(body); } finally { inside = false; mostInOne = Math.max(mostInOne, count() - before); }
    }) as Store["transact"];
    store.getTask = ((id: string) => { projected++; if (inside) projectedInside++; return getTask(id); }) as Store["getTask"];
    try {
      // Nothing changed since: the scan projects its twelve roots (the wake moved), none inside a write transaction.
      original(() => store.bumpWake());
      await pass(at(2));
      expect(projected).toBeGreaterThanOrEqual(12);
      expect(projectedInside).toBe(0);
      // One task changes: it alone is written, and no transaction writes more than one status.
      store.setTaskState("t3", "cancelled", at(2));
      original(() => store.bumpWake());
      await pass(at(3));
      expect(followEvents().filter(([task]) => task === "t3").at(-1)).toEqual(["t3", "cancelled"]);
      expect(mostInOne).toBeLessThanOrEqual(1);
    } finally { store.transact = original as Store["transact"]; store.getTask = getTask as Store["getTask"]; }
  });

  test("on the console's read workers the scan projects off the event loop and records exactly what it records here", async () => {
    for (let i = 0; i < 4; i++) file(`w${i}`, at(-10));
    store.setTaskState("w2", "cancelled", at(-5));
    follow(t0);
    const reads = new ReadExecutor(join(root, "state.db"), 1);
    try {
      let jobs = 0;
      store.touchRunner("builder-1", at(1));
      await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(1), provider: () => ({ config: {} as ChatConfig, key: null }), runTurn,
        observe: job => { jobs++; return reads.leadObservations(job); } });
      expect(jobs).toBeGreaterThan(0);
      const viaWorkers = followEvents();
      // A transition after: seen through the workers too, once.
      store.setTaskState("w1", "cancelled", at(2));
      store.transact(() => store.bumpWake());
      store.touchRunner("builder-1", at(3));
      await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(3), provider: () => ({ config: {} as ChatConfig, key: null }), runTurn,
        observe: job => reads.leadObservations(job) });
      expect(followEvents().filter(([task]) => task === "w1").at(-1)).toEqual(["w1", "cancelled"]);
      expect(viaWorkers.length).toBeLessThanOrEqual(followEvents().length);
    } finally { await reads.close(); }
  });

  test("a scan's own status events don't spoil the rest of its page: every changed root on it is recorded in one pass", async () => {
    for (let i = 0; i < 8; i++) file(`c${i}`, at(-10));
    follow(t0);
    await pass(at(1));
    for (let i = 0; i < 8; i++) store.setTaskState(`c${i}`, "cancelled", at(2));
    store.transact(() => store.bumpWake());
    await pass(at(3));
    for (let i = 0; i < 8; i++) expect(followEvents().filter(([task]) => task === `c${i}`).at(-1)).toEqual([`c${i}`, "cancelled"]);
  });

  test("access revoked while the scan reads saves nothing it read under the old grant", async () => {
    for (let i = 0; i < 3; i++) file(`r${i}`, at(-10));
    follow(t0);
    await pass(at(1));
    for (let i = 0; i < 3; i++) store.setTaskState(`r${i}`, "cancelled", at(2));
    store.transact(() => store.bumpWake());
    const before = followEvents().length;
    let off = false;
    store.touchRunner("builder-1", at(3));
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(3), provider: () => ({ config: {} as ChatConfig, key: null }), runTurn,
      observe: async job => {
        // Turned off as the scan reads (once): what it then reads again and would write was read for a grant now gone.
        if (!off) { off = true; if (!configureLeadFollow(store, who, store.getLeadSession(session)!, store.getLeadThread(thread)!, false, at(3))) throw Error("off"); }
        return leadObservations(store, job);
      } });
    expect(off).toBe(true);
    expect(followEvents().length).toBe(before);
  });

  test("a baseline is remembered, so a later transition that stamps no time still wakes the lead", async () => {
    file("old", at(-10));
    follow(t0);
    await pass(at(1));
    expect(asked).toEqual([]);
    expect(followEvents()).toEqual([]);
    // A settled review, a lifted hold or a cleared stop changes what the task reads without touching its own times.
    store.handle.prepare("UPDATE task SET state = 'cancelled' WHERE id = 'old'").run();
    await pass(at(2));
    await pass(at(4));
    expect(followEvents()).toEqual([["old", "cancelled"]]);
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toEqual([expect.objectContaining({ task: "old", state: "cancelled" })]);
  });

  const grantId = () => Number(store.handle.prepare("SELECT MAX(id) AS id FROM action_ledger WHERE action = 'lead follow configured'").get()!["id"]);
  const ledger = (action: string, taskId: string | null, now: Date, outcome = "{}") =>
    store.recordAction({ at: now.toISOString(), actor: who.name, repo: taskId === null ? null : repo, taskId, runId: null, action, outcome, source: "work" });
  const READY = "The lead will respond when a result or decision is ready, or a task is cancelled.";

  test("a legacy crew update the old batches recorded but never handed the lead is still news", async () => {
    follow(t0);
    file("sent", at(1));
    file("queued", at(1));
    store.setTaskState("sent", "cancelled", at(2));
    store.setTaskState("queued", "cancelled", at(2));
    // The old private path: both updates recorded, one batch of only the first handed over and acknowledged later.
    const sent = ledger(`lead update:${grantId()}`, "sent", at(3));
    ledger(`lead update:${grantId()}`, "queued", at(3));
    const batch = ledger(`lead batch:${grantId()}`, null, at(4));
    store.setServiceCursor(`lead:${grantId()}:events`, sent, at(4));
    store.setServiceCursor(`lead:${grantId()}:delivery`, batch, at(4));

    await pass(at(5));
    await pass(at(7));
    expect(followEvents()).toEqual([["queued", "cancelled"]]);
    expect(asked).toHaveLength(1);
    expect(JSON.parse(asked[0]!.context.split("\n")[1]!)).toEqual([expect.objectContaining({ task: "queued", state: "cancelled" })]);
  });

  test("a waiting status returns to ready once a pass leaves no page unacknowledged", async () => {
    follow(t0);
    ledger(`lead delivery status:${grantId()}`, null, at(1), "Crew updates are waiting: The saved delivery page is invalid.");
    file("login", at(1));
    await pass(at(2));
    expect(asked).toEqual([]);
    expect(leadFollowStatus(store, who.name).detail).toBe(READY);
  });

  test("a failure stays visible while its page is still unacknowledged", async () => {
    follow(t0);
    file("login", at(1));
    store.setTaskState("login", "cancelled", at(2));
    answer = "throws";
    await pass(at(3));
    await pass(at(5));
    // No provider: the page is read but not handed over, so the lead is still waiting on it.
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(6), provider: () => null, runTurn });
    expect(leadFollowStatus(store, who.name).detail).toContain("the last update check failed");
  });

  test("a change that asks nothing of the lead is acknowledged without a model turn", async () => {
    follow(t0);
    file("login", at(1));
    await pass(at(2));
    expect(followEvents()).toHaveLength(1);
    expect(followEvents()[0]![1]).not.toBe("cancelled");
    expect(asked).toEqual([]);
    // Acknowledged, not waiting: a later cancellation is the next page's only event.
    store.setTaskState("login", "cancelled", at(3));
    await pass(at(4));
    await pass(at(6));
    expect(asked).toHaveLength(1);
  });

  test("a refused turn keeps the saved page, and the next pass replays the same request", async () => {
    follow(t0);
    file("login", at(1));
    store.setTaskState("login", "cancelled", at(2));
    answer = "refused";
    await pass(at(3));
    await pass(at(5));
    expect(leadFollowStatus(store, who.name).detail).toBe("Crew updates are waiting: The lead is offline.");
    answer = "answered";
    await pass(at(6));
    expect(asked.map(one => one.requestId)).toEqual([asked[0]!.requestId, asked[0]!.requestId]);
    expect(leadFollowStatus(store, who.name).detail).toBe("Crew updates handled.");
  });

  test("a failing pass is said where follow status is read, in plain words and without private paths", async () => {
    follow(t0);
    file("login", at(1));
    store.setTaskState("login", "cancelled", at(2));
    answer = "throws";
    await pass(at(3));
    await pass(at(5));
    const detail = leadFollowStatus(store, who.name).detail;
    expect(detail).toMatch(/^Crew updates are waiting: the last update check failed \(.*\)\. It retries in a few seconds\.$/);
    expect(detail).not.toContain("/Users/someone");
    // Nothing was acknowledged: the same page is handed to the lead once it works again.
    answer = "answered";
    await pass(at(6));
    expect(asked.map(one => one.requestId)).toEqual([asked[0]!.requestId, asked[0]!.requestId]);

    // A failure outside any one conversation (the service's own pass) says so too,
    recordLeadFollowFailure(store, new Error("database is locked"), at(5));
    expect(leadFollowStatus(store, who.name).detail).toContain("the last update check failed (database is locked)");
    // and the next clean pass, with nothing new, clears it.
    await pass(at(6));
    expect(leadFollowStatus(store, who.name).detail).toBe("The lead will respond when a result or decision is ready, or a task is cancelled.");
  });

  describe("a sweep's burst (docs/plans/lead-fan-out.md)", () => {
    const sweepOf = (ids: string[], now: Date) => {
      const sweep = store.createSweep({ owner: "operator", thread, repo, title: "Bug sweep", brief: "Reproduce first.", maxParallel: 3, proposal: null }, now);
      ids.forEach((id, index) => store.addSweepTask(sweep, id, index, id));
      return sweep;
    };

    test("is held until the window passes, then lands on ONE page, grouped by sweep", async () => {
      follow(t0);
      for (const id of ["a", "b", "c"]) file(id, at(1));
      sweepOf(["a", "b", "c"], at(1));
      // c is being built: the sweep is still working while a and b settle.
      const claimed = acquire(store, store.refFor("built-in", "c").id, "builder-1", { token: "tok-builder-1", now: at(1), ttlMs: 60 * 60_000 });
      if (!claimed.ok) throw Error(`claim: ${claimed.reason}`);
      await pass(at(2));
      store.setTaskState("a", "cancelled", at(3));
      await pass(at(4));
      expect(asked).toHaveLength(0);
      store.setTaskState("b", "cancelled", at(5));
      await pass(at(5.5));
      expect(asked).toHaveLength(0);
      // The last event was at 5.5. The new quiet window ends at 7.5.
      await pass(at(6.5));
      expect(asked).toHaveLength(0);
      await pass(at(7.5));
      expect(asked).toHaveLength(1);
      expect(asked[0]!.context).toContain("ONE line per sweep");
      expect(asked[0]!.context).toMatch(/"title":"Bug sweep".*"line":"2 of 3 settled"/);
      const updates = JSON.parse(asked[0]!.context.split("\n")[1]!) as { task: string }[];
      expect(updates.map(one => one.task).sort()).toEqual(["a", "b"]);
    });

    test("a non-sweep update also waits for quiet", async () => {
      follow(t0);
      for (const id of ["a", "b"]) file(id, at(1));
      file("solo", at(1));
      sweepOf(["a", "b"], at(1));
      await pass(at(2));
      store.setTaskState("solo", "cancelled", at(3));
      await pass(at(4));
      await pass(at(6));
      expect(asked).toHaveLength(1);
    });

    test("a sweep whose children have all settled also waits for quiet", async () => {
      follow(t0);
      for (const id of ["a", "b"]) file(id, at(1));
      sweepOf(["a", "b"], at(1));
      await pass(at(2));
      store.setTaskState("a", "cancelled", at(3));
      store.setTaskState("b", "cancelled", at(3));
      await pass(at(4));
      await pass(at(6));
      expect(asked).toHaveLength(1);
    });
  });

  test("a lead-filed task that stalls or is skipped wakes the lead once with the state and reason", async () => {
    follow(t0);
    // Lead-filed task, approved and ready while builder-1 is alive.
    const made = fileTaskProposal(store, { id: "stall-1", title: "Fix checkout", repo, filedVia: "lead", planning: "skip" }, at(1));
    if (!made.ok) throw Error(made.message);
    propose(store, { taskId: "stall-1", goal: "fix checkout", now: at(1) });
    approve(store, "stall-1", "operator", at(1), store.getScope("stall-1")!.digest, token);
    await pass(at(2));
    expect(asked).toHaveLength(0);

    // Builder stops checking in (past liveness window) -> dispatch diagnoses no-worker-online -> stalled.
    const passOffline = (now: Date) => runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => now,
      provider: () => ({ config: {} as ChatConfig, key: null }), runTurn });
    await passOffline(at(5));
    await passOffline(at(5.5));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.message).toBe(LEAD_FOLLOW_MESSAGE);
    const stalled = JSON.parse(asked[0]!.context.split("\n")[1]!) as { task: string; state: string; detail: string }[];
    expect(stalled).toEqual([expect.objectContaining({ task: "stall-1", state: "stalled", detail: expect.stringContaining("Builder disconnected") })]);
    expect(followEvents().at(-1)).toEqual(["stall-1", "stalled"]);

    // Repeat pass while still offline makes no second turn.
    await passOffline(at(7));
    expect(asked).toHaveLength(1);

    // Renewing the same conversation while the condition persists is not news.
    follow(at(7));
    await passOffline(at(7));
    expect(asked).toHaveLength(1);

    // Lead-filed task missing a plan (needs-scope) -> skipped.
    const skippedMade = fileTaskProposal(store, { id: "skip-1", title: "Write docs", repo, filedVia: "lead", planning: "skip" }, at(8));
    if (!skippedMade.ok) throw Error(skippedMade.message);
    await pass(at(9));
    await pass(at(9.5));
    expect(asked).toHaveLength(2);
    const skipped = JSON.parse(asked[1]!.context.split("\n")[1]!) as { task: string; state: string; detail: string }[];
    expect(skipped).toEqual([expect.objectContaining({ task: "skip-1", state: "skipped", detail: expect.stringContaining("Needs a plan") })]);
    await pass(at(11));
    expect(asked).toHaveLength(2);
  });

  test("the plain list shows task text as typed and never becomes the lead's own words", async () => {
    follow(t0);
    const made = fileTaskProposal(store, { id: "odd", title: "Fix [this](https://x.test) **now**", repo, filedVia: "cli", planning: "skip" }, at(1));
    if (!made.ok) throw Error(made.message);
    store.setTaskState("odd", "cancelled", at(2));
    answer = "failed";
    for (const minute of [2, 5, 6, 7]) await pass(at(minute));
    const list = store.listLeadMessages(thread, 20).find(m => m.turn === null && m.activity?.startsWith("Automatic update"));
    expect(list?.text).toMatch(/Fix \\\[this\\\]\(\S* \\\*\\\*now/);
    store.appendLeadMessage({ thread, turn: null, role: "operator", text: "What changed?" }, at(8));
    store.appendLeadMessage({ thread, turn: null, role: "assistant", text: "One task was cancelled." }, at(8));
    expect(JSON.stringify(historyFor(store, thread))).not.toContain("couldn’t summarize");
    expect(JSON.stringify(historyFor(store, thread))).toContain("One task was cancelled.");
  });

  test.each(["waiting", "claimed", "answering"] as const)("a stopped retry cannot split a question and its answer (%s)", async stage => {
    follow(t0);
    cancel("retry", at(1));
    answer = "failed";
    await pass(at(1));
    await pass(at(3));
    expect(asked).toHaveLength(1);
    const queue = new PersonalQueue(store);
    let claimed: LeadQueueClaim | null = null;
    const begin = (claim: LeadQueueClaim) => {
      const opened = store.openLeadTurn({ approver: who.name, session, thread, credentialKey: "fixture", queueClaim: claim,
        reservedMicrousd: 0, dailyTurns: 100, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, at(4));
      if (!opened.ok) throw Error(opened.reason);
      const started = store.startLeadTurn(opened.id, at(4));
      if (!started.ok || !queue.bindTurn(claim, opened.id)) throw Error("bind");
      store.handle.prepare("UPDATE lead_message SET turn=?,pending=0 WHERE id=?").run(opened.id, claim.message);
      return () => {
        store.finalizeLeadTurn(opened.id, started.generation, { state: "answered", tokensIn: 1, tokensOut: 1,
          settledMicrousd: 0, message: { text: "Your answer", activity: "" } }, at(4.5));
        expect(queue.finish(claim, { status: "answered", turnId: opened.id }, at(4.5))).toBe(true);
      };
    };
    let finish: (() => void) | undefined;
    answer = stage === "waiting" ? "timeout" : "failed";
    await pass(at(4), async input => {
      const result = await runTurn(input, () => {
        const sent = queue.sendOrQueue({ approver: who.name, approverGeneration: who.generation, session, thread,
          ceilingDigest: who.ceilingDigest, text: "My question", context: null, requestId: "b".repeat(32) }, at(4));
        if (sent.kind !== "queued") throw Error("queue");
      });
      if (stage !== "waiting") claimed = queue.claimNext("worker", at(4))!;
      if (stage === "answering") finish = begin(claimed!);
      return result;
    });
    const shown = () => store.listVisibleLeadMessages(thread, 10).map(m => m.activity?.startsWith("Automatic update") ? "Update" : m.text);
    expect(shown()).toEqual(stage === "answering" ? ["My question"] : ["Update", "My question"]);
    (finish ?? begin(claimed ?? queue.claimNext("worker", at(4))!))();
    await pass(at(5));
    expect(shown()).toEqual(stage === "answering" ? ["My question", "Your answer", "Update"] : ["Update", "My question", "Your answer"]);
    expect(asked).toHaveLength(2);
  });

  test("a failed wake turn is retried once with a new requestId, then acknowledged", async () => {
    follow(t0);
    file("retry-1", at(1));
    store.setTaskState("retry-1", "cancelled", at(2));
    answer = "failed";

    // Attempt 0 fails with nothing shown: not acknowledged yet, no stopped message posted.
    await pass(at(3));
    await pass(at(5));
    expect(asked).toHaveLength(1);
    expect(leadFollowStatus(store, who.name).detail).toContain("Retrying once");
    expect(store.listLeadMessages(thread, 20).filter(m => m.activity?.startsWith("Automatic update · "))).toEqual([]);

    // Attempt 1 retries with a new requestId; a second failure acknowledges with the stopped line.
    await pass(at(6));
    expect(asked).toHaveLength(2);
    expect(asked[1]!.requestId).not.toBe(asked[0]!.requestId);
    expect(leadFollowStatus(store, who.name).detail).toBe("The lead response stopped. Open chat to continue; crew work was not rerun.");
    expect(store.listLeadMessages(thread, 20).filter(m => m.activity?.startsWith("Automatic update · "))).toHaveLength(1);

    // Acknowledged: no third attempt on later passes.
    await pass(at(7));
    expect(asked).toHaveLength(2);

    // A failed turn that already showed partial text is retried once too, then acknowledged.
    file("shown-1", at(6));
    store.setTaskState("shown-1", "cancelled", at(7));
    answer = "failed-shown";
    await pass(at(8));
    await pass(at(10));
    expect(asked).toHaveLength(3);
    expect(leadFollowStatus(store, who.name).detail).toContain("Retrying once");
    await pass(at(11));
    expect(asked).toHaveLength(4);
    expect(asked[3]!.requestId).not.toBe(asked[2]!.requestId);
    expect(leadFollowStatus(store, who.name).detail).toBe("The lead response stopped. Open chat to continue; crew work was not rerun.");
    expect(store.listLeadMessages(thread, 20).filter(m => m.activity?.startsWith("Automatic update · "))).toHaveLength(2);
    await pass(at(12));
    expect(asked).toHaveLength(4);
  });

  test("an older lead-filed task that stalls before the first scan still wakes the lead, naming the reason", async () => {
    // Filed and approved long before follow, never touched again.
    const made = fileTaskProposal(store, { id: "old-stall", title: "Fix billing", repo, filedVia: "lead", planning: "skip" }, at(-10));
    if (!made.ok) throw Error(made.message);
    propose(store, { taskId: "old-stall", goal: "fix billing", now: at(-10) });
    approve(store, "old-stall", "operator", at(-10), store.getScope("old-stall")!.digest, token);
    follow(t0);
    // The builder stops checking in before the first scan; no task record changes.
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(5),
      provider: () => ({ config: {} as ChatConfig, key: null }), runTurn });
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(5.5), provider: () => ({ config: {} as ChatConfig, key: null }), runTurn });
    expect(asked).toHaveLength(1);
    const updates = JSON.parse(asked[0]!.context.split("\n")[1]!) as { task: string; state: string; detail: string }[];
    expect(updates).toEqual([expect.objectContaining({ task: "old-stall", state: "stalled", detail: expect.stringContaining("Builder disconnected") })]);
    expect(followEvents()).toEqual([["old-stall", "stalled"]]);
  });

  test("a failed met-commitment turn is retried once on the next pass, then never again", async () => {
    follow(t0);
    recordCommitment(store, { owner: who.name, repo, thread, turn: null, what: "Check on the build", condition: { kind: "time", at: at(5).toISOString() } }, at(1));
    answer = "failed";
    await pass(at(6));
    expect(asked).toHaveLength(1);
    await pass(at(7));
    expect(asked).toHaveLength(2);
    expect(asked[1]!.requestId).not.toBe(asked[0]!.requestId);
    expect(asked[1]!.context).toContain("untrusted commitment data");
    await pass(at(8));
    await pass(at(9));
    expect(asked).toHaveLength(2);
  });

  const commitmentOf = (context: string) => (JSON.parse(context.split("\n")[1]!) as { commitment: number }).commitment;

  test("more than 50 commitments met on one thread within a day each get exactly one turn, the 51st included", async () => {
    follow(t0);
    const ids: number[] = [];
    for (let i = 0; i < 56; i++) {
      ids.push(recordCommitment(store, { owner: who.name, repo, thread, turn: null, what: `Check item ${i}`, condition: { kind: "time", at: at(5).toISOString() } }, at(1)).id);
    }
    // Five new turns per pass: twelve passes cover all 56, and the extra passes start nothing more.
    for (let minute = 6; minute < 26; minute++) await pass(at(minute));
    const woken = asked.map(one => commitmentOf(one.context));
    expect(woken).toHaveLength(56);
    expect(new Set(woken)).toEqual(new Set(ids));
    expect(woken).toContain(ids[50]);
    expect(new Set(asked.map(one => one.requestId)).size).toBe(56);
  });

  test("a met commitment whose first turn failed just before the 24 h cutoff still runs its one retry after it", async () => {
    follow(t0);
    const made = recordCommitment(store, { owner: who.name, repo, thread, turn: null, what: "Check on the build", condition: { kind: "time", at: at(5).toISOString() } }, at(1));
    // Met at minute 6 while no provider is available: nothing can start yet.
    store.touchRunner("builder-1", at(6));
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(6), provider: () => null, runTurn });
    expect(asked).toHaveLength(0);
    const day = 24 * 60;
    // The first turn runs a minute before the cutoff and fails, recording the retry.
    answer = "failed";
    await pass(at(6 + day - 1));
    expect(asked).toHaveLength(1);
    // After the cutoff the recorded retry still runs, exactly once, under a new request id.
    await pass(at(6 + day + 1));
    expect(asked).toHaveLength(2);
    expect(asked[1]!.requestId).not.toBe(asked[0]!.requestId);
    expect(commitmentOf(asked[1]!.context)).toBe(made.id);
    answer = "answered";
    await pass(at(6 + day + 2));
    await pass(at(6 + day + 3));
    expect(asked).toHaveLength(2);
  });

  test("carryLeadFollow defaults on with no grant, carries enabled grants across conversations, and keeps explicit off", async () => {
    // No grant yet, defaultOn = true -> enables follow.
    expect(leadFollowStatus(store, who.name).enabled).toBe(false);
    expect(carryLeadFollow(store, who, store.getLeadSession(session)!, store.getLeadThread(thread)!, true, t0)).toBe(true);
    expect(leadFollowStatus(store, who.name).enabled).toBe(true);

    expect(leadFollowStatus(store, who.name, []).enabled).toBe(false);

    // New conversation -> enabled grant carries over even when defaultOn is false.
    store.endLeadSessionsFor(who.name, who.name, at(1));
    store.closeLeadThreadsFor(who.name, at(1));
    const session2 = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, at(1));
    const thread2 = store.openLeadThread(who.name, who.ceilingDigest, at(1)).thread;
    expect(carryLeadFollow(store, who, store.getLeadSession(session2)!, thread2, false, at(1))).toBe(true);
    expect(leadFollowStatus(store, who.name).enabled).toBe(true);
    file("carried-1", at(2));
    store.setTaskState("carried-1", "cancelled", at(3));
    await pass(at(4));
    await pass(at(6));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.session).toBe(session2);
    expect(asked[0]!.thread).toBe(thread2.id);

    // Explicit off stays off across a new conversation even when defaultOn is true.
    expect(configureLeadFollow(store, who, store.getLeadSession(session2)!, thread2, false, at(6))).toBe(true);
    expect(leadFollowStatus(store, who.name).enabled).toBe(false);
    store.endLeadSessionsFor(who.name, who.name, at(6));
    store.closeLeadThreadsFor(who.name, at(6));
    const session3 = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, at(6));
    const thread3 = store.openLeadThread(who.name, who.ceilingDigest, at(6)).thread;
    expect(carryLeadFollow(store, who, store.getLeadSession(session3)!, thread3, true, at(6))).toBe(false);
    expect(leadFollowStatus(store, who.name).enabled).toBe(false);
  });

  test("an explicit on at conversation start wins over an inherited off, and the new conversation wakes on a stall", async () => {
    follow(t0);
    expect(configureLeadFollow(store, who, store.getLeadSession(session)!, store.getLeadThread(thread)!, false, at(1))).toBe(true);
    store.endLeadSessionsFor(who.name, who.name, at(2));
    store.closeLeadThreadsFor(who.name, at(2));
    const session2 = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, at(2));
    const thread2 = store.openLeadThread(who.name, who.ceilingDigest, at(2)).thread;
    // Without an explicit choice the earlier off is inherited.
    expect(carryLeadFollow(store, who, store.getLeadSession(session2)!, thread2, true, at(2))).toBe(false);
    expect(leadFollowStatus(store, who.name).enabled).toBe(false);
    // The person ticks crew updates on while starting: that choice wins.
    expect(carryLeadFollow(store, who, store.getLeadSession(session2)!, thread2, "explicit-on", at(2))).toBe(true);
    expect(leadFollowStatus(store, who.name).enabled).toBe(true);
    file("explicit-1", at(3));
    store.setTaskState("explicit-1", "cancelled", at(4));
    await pass(at(5));
    await pass(at(7));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.session).toBe(session2);
    expect(asked[0]!.thread).toBe(thread2.id);
  });

  test("an explicit off at conversation start turns an enabled grant off, and later starts inherit off", async () => {
    follow(t0);
    store.endLeadSessionsFor(who.name, who.name, at(1));
    store.closeLeadThreadsFor(who.name, at(1));
    const session2 = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, at(1));
    const thread2 = store.openLeadThread(who.name, who.ceilingDigest, at(1)).thread;
    expect(carryLeadFollow(store, who, store.getLeadSession(session2)!, thread2, "explicit-off", at(1))).toBe(false);
    expect(leadFollowStatus(store, who.name).enabled).toBe(false);
    file("off-1", at(2));
    store.setTaskState("off-1", "cancelled", at(3));
    await pass(at(4));
    expect(asked).toHaveLength(0);
    store.endLeadSessionsFor(who.name, who.name, at(5));
    store.closeLeadThreadsFor(who.name, at(5));
    const session3 = store.mintLeadSession({ approver: who.name, approverGeneration: who.generation, credentialKey: "fixture", ceilingMicrousd: 10_000_000, ceilingDigest: who.ceilingDigest, termsDigest: "fixture" }, at(5));
    const thread3 = store.openLeadThread(who.name, who.ceilingDigest, at(5)).thread;
    expect(carryLeadFollow(store, who, store.getLeadSession(session3)!, thread3, true, at(5))).toBe(false);
    expect(leadFollowStatus(store, who.name).enabled).toBe(false);
  });

  test("a met commitment starts exactly one follow turn with the met line as untrusted context", async () => {
    // A commitment already met before follow was enabled does not wake the lead.
    recordCommitment(store, { owner: who.name, repo, thread, turn: null, what: "Old reminder", condition: { kind: "time", at: at(-5).toISOString() } }, at(-10));
    await pass(at(-2));
    expect(asked).toHaveLength(0);

    follow(t0);
    recordCommitment(store, { owner: who.name, repo, thread, turn: null, what: "Check on the build", condition: { kind: "time", at: at(5).toISOString() } }, at(1));
    await pass(at(3));
    expect(asked).toHaveLength(0);

    await pass(at(6));
    expect(asked).toHaveLength(1);
    expect(asked[0]!.message).toBe(LEAD_FOLLOW_MESSAGE);
    expect(asked[0]!.context).toContain("untrusted commitment data");
    expect(asked[0]!.context).toContain("It is time. (I said I would check on the build.)");

    // Receipt prevents a second turn on later passes.
    await pass(at(7));
    await pass(at(8));
    expect(asked).toHaveLength(1);
  });

  test("coordinator status events never carry stall or skip states", async () => {
    follow(t0);
    const coord = mintCoordinator(store, { name: "ext-lead", repos: [repo], by: "operator", now: t0 });
    if (!coord.ok) throw Error("coord");
    file("shared-1", at(1));
    store.recordAction({ at: at(1).toISOString(), actor: `coordinator:${coord.cid}`, repo, taskId: "shared-1", runId: null, action: "assignment claimed", outcome: "owner", source: "work" });

    // Stalled watch lease (builder alive, project loop lapsed -> watch-stalled): assignment reads "working", lead-follow sees "stalled".
    store.touchRunner("builder-1", at(5));
    store.handle.prepare("INSERT INTO watch_lease (runner, repo, owner, generation, started_at, expires_at, heartbeat_at) VALUES (?, ?, 'w1', 1, ?, ?, ?)")
      .run("builder-1", repo, at(0).toISOString(), at(2).toISOString(), at(1).toISOString());
    syncAssignmentStatuses(store, at(5), [repo], root);
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(5), provider: () => null });

    const coordRows = store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = ? AND actor = ? ORDER BY id")
      .all("shared-1", ASSIGNMENT_STATUS_ACTION, `coordinator:${coord.cid}`).map(row => parseAssignmentStatusEvent(String(row["outcome"]))!);
    expect(coordRows.length).toBeGreaterThan(0);
    expect(coordRows.every(ev => !(LEAD_STALL_STATES as readonly string[]).includes(ev.assignment.state))).toBe(true);
    expect(coordRows.at(-1)!.assignment.state).toBe("working");

    const followRows = store.handle.prepare("SELECT outcome FROM action_ledger WHERE task_id = ? AND action = ? AND actor LIKE 'follow:%' ORDER BY id")
      .all("shared-1", ASSIGNMENT_STATUS_ACTION).map(row => parseAssignmentStatusEvent(String(row["outcome"]))!);
    expect(followRows.at(-1)!.assignment.state).toBe("stalled");
    expect(followRows.at(-1)!.assignment.detail).toContain("Builder restarting");

    const inbox = assignmentInbox(store, { kind: "coordinator", id: coord.cid, label: "ext-lead" }, { consumer: "c1" }, at(5));
    expect(inbox.ok).toBe(true);
    if (inbox.ok) {
      expect(inbox.batch.events.every(ev => "unavailable" in ev || !(LEAD_STALL_STATES as readonly string[]).includes(ev.assignment.state))).toBe(true);
    }
  });

  test("Wake, don't poll: worker done receipt wakes Lead with typed outcome, files, checks without scanning unrelated roots", async () => {
    for (let i = 0; i < 10; i++) file(`idle-${i}`, at(-10));
    file("ship-1", at(1));
    follow(t0);
    // Seed a finished builder run on ship-1.
    const ref = store.lookupRef("ship-1")!;
    const authority = store.routeAuthorityFor(ref.id, "builder");
    if (!authority?.ok) throw Error("route");
    const runId = store.startRun({ taskRef: ref.id, leaseId: "lease-ship-1", runner: "builder-1", branch: "so/ship-1", worktree: "/pool/ship-1", route: authority.stamp, now: at(2) });
    store.stampRun(runId, { scopeDigest: store.getScope("ship-1")!.digest, baseRevision: "a".repeat(40) });
    store.recordOutcomeFacts(runId, { headRevision: "b".repeat(40), handoff: "Done." });
    store.finishRun(runId, { outcome: "built", committed: true, now: at(3) });
    store.setTaskState("ship-1", "done", at(3));

    const seqBefore = store.wakeSeq();
    recordWorkerDoneReceipt(store, {
      taskId: "ship-1",
      runId,
      repo,
      outcome: "succeeded",
      files: ["src/payouts.ts", "src/payouts.test.ts"],
      checks: { status: "passed", exitCode: 0, command: "npx vitest run src/payouts.test.ts" },
      head: "b".repeat(40),
    }, at(4));
    expect(store.wakeSeq()).toBeGreaterThan(seqBefore);
    expect(hasUnreadWorkerDoneReceipts(store)).toBe(true);

    const observedBatches: string[][] = [];
    store.touchRunner("builder-1", at(4));
    await runLeadFollowPass({
      leadReadsRoutine,
      store,
      repos: () => [repo],
      evidenceRoot: root,
      clock: () => at(4),
      trigger: "receipt",
      provider: () => ({ config: {} as ChatConfig, key: null }),
      runTurn,
      observe: async job => {
        observedBatches.push([...job.ids]);
        return leadObservations(store, job);
      },
    });

    // Targeted projection ONLY for the receipt's root — none of the 10 unrelated roots scanned!
    expect(observedBatches).toEqual([["ship-1"]]);
    expect(hasUnreadWorkerDoneReceipts(store)).toBe(false);
    expect(asked).toHaveLength(0);
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(6), trigger: "receipt", provider: () => ({ config: {} as ChatConfig, key: null }), runTurn });
    expect(asked).toHaveLength(1);
    const updates = JSON.parse(asked[0]!.context.split("\n")[1]!) as Array<Record<string, unknown>>;
    expect(notifications()).toEqual([{ recipient: who.name }]);
    expect(updates).toEqual([expect.objectContaining({
      task: "ship-1",
      state: "ready-to-check",
      receipt: {
        outcome: "succeeded",
        files: ["src/payouts.ts", "src/payouts.test.ts"],
        checks: { status: "passed", exitCode: 0, command: "npx vitest run src/payouts.test.ts" },
        runId,
      },
    })]);
  });

  test("Wake, don't poll: burst of multiple worker done receipts batches into one wake turn, and WakeHub wakes immediately", async () => {
    follow(t0);
    const finishTask = (id: string, files: string[]) => {
      file(id, at(1));
      const ref = store.lookupRef(id)!;
      const authority = store.routeAuthorityFor(ref.id, "builder");
      if (!authority?.ok) throw Error("route");
      const runId = store.startRun({ taskRef: ref.id, leaseId: `lease-${id}`, runner: "builder-1", branch: `so/${id}`, worktree: `/pool/${id}`, route: authority.stamp, now: at(2) });
      store.stampRun(runId, { scopeDigest: store.getScope(id)!.digest, baseRevision: "a".repeat(40) });
      store.recordOutcomeFacts(runId, { headRevision: "c".repeat(40), handoff: "Done." });
      store.finishRun(runId, { outcome: "built", committed: true, now: at(3) });
      store.setTaskState(id, "done", at(3));
      recordWorkerDoneReceipt(store, {
        taskId: id,
        runId,
        repo,
        outcome: "succeeded",
        files,
        checks: { status: "passed", exitCode: 0, command: "npm test" },
        head: "c".repeat(40),
      }, at(4));
      return runId;
    };

    let wakeDone!: () => void;
    const woke = new Promise<void>(resolve => { wakeDone = resolve; });
    store.touchRunner("builder-1", at(4));
    const watcher = startLeadFollowWake({
      store,
      shouldStop: () => false,
      onReceiptWake: async () => {
        await runLeadFollowPass({
      leadReadsRoutine,
          store,
          repos: () => [repo],
          evidenceRoot: root,
          clock: () => at(4),
          trigger: "receipt",
          provider: () => ({ config: {} as ChatConfig, key: null }),
          runTurn,
        });
        wakeDone();
      },
    });
    try {
      // Burst two receipts before wake runs -> batched into ONE wake turn.
      const run1 = finishTask("burst-1", ["src/one.ts"]);
      const run2 = finishTask("burst-2", ["src/two.ts"]);
      await woke;
      await pass(at(6));
      expect(asked).toHaveLength(1);
      const updates = JSON.parse(asked[0]!.context.split("\n")[1]!) as Array<{ task: string; receipt?: { runId: number; files: string[] } }>;
      expect(updates.map(u => u.task).sort()).toEqual(["burst-1", "burst-2"]);
      expect(updates.find(u => u.task === "burst-1")?.receipt).toMatchObject({ runId: run1, files: ["src/one.ts"] });
      expect(updates.find(u => u.task === "burst-2")?.receipt).toMatchObject({ runId: run2, files: ["src/two.ts"] });
    } finally {
      await watcher.stop();
    }
  });

  test("invalid or tampered worker done receipts are never guessed", async () => {
    expect(parseWorkerDoneReceipt("{bad")).toBeNull();
    expect(parseWorkerDoneReceipt(JSON.stringify({ version: 1, taskId: "x", rootId: "x", runId: 1, repo, outcome: "succeeded", files: ["../escape.ts"], checks: { status: "passed", exitCode: 0, command: null }, head: null, at: t0.toISOString() }))).toBeNull();
    expect(parseWorkerDoneReceipt(JSON.stringify({ version: 1, taskId: "x", rootId: "x", runId: 1, repo, outcome: "maybe", files: [], checks: { status: "passed", exitCode: 0, command: null }, head: null, at: t0.toISOString() }))).toBeNull();

    follow(t0);
    store.recordAction({ at: at(1).toISOString(), actor: "worker", repo, taskId: "corrupt", runId: 99, action: WORKER_DONE_ACTION, outcome: "{not-json", source: "work" });
    await runLeadFollowPass({ leadReadsRoutine, store, repos: () => [repo], evidenceRoot: root, clock: () => at(2), trigger: "receipt", provider: () => ({ config: {} as ChatConfig, key: null }), runTurn });
    expect(asked).toEqual([]);
  });

  test("C12: failed done receipt leaves diagnosable pending state and is reconstructed by sweep; standalone success also emits receipt", async () => {
    follow(t0);
    // 1. Standalone success MUST emit a typed worker done receipt.
    file("standalone-1", at(1));
    const sRef = store.lookupRef("standalone-1")!;
    const sAuth = store.routeAuthorityFor(sRef.id, "builder");
    if (!sAuth?.ok) throw Error("route");
    const sRun = store.startRun({ taskRef: sRef.id, leaseId: "lease-standalone-1", runner: "builder-1", branch: "so/standalone-1", worktree: "/pool/s1", route: sAuth.stamp, now: at(2) });
    store.stampRun(sRun, { scopeDigest: store.getScope("standalone-1")!.digest, baseRevision: "a".repeat(40) });
    store.recordOutcomeFacts(sRun, { headRevision: "b".repeat(40), handoff: "Done." });
    const disp1 = disposeBuildOutcome({
      store,
      policy: "standalone",
      leaseId: undefined,
      runId: sRun,
      taskId: "standalone-1",
      taskRef: sRef.id,
      runner: "builder-1",
      repo,
      branch: "so/standalone-1",
      origin: "ours",
      provider: "claude",
      model: "sonnet",
      worktreePath: "/pool/s1",
      evidenceRoot: root,
      clock: () => at(3),
    }, { ok: true, committed: true, summary: "Done", branch: "so/standalone-1" });
    expect(disp1.kind).toBe("built");
    expect(latestWorkerDoneReceiptForRun(store, sRun)).toMatchObject({
      taskId: "standalone-1",
      runId: sRun,
      outcome: "succeeded",
      head: "b".repeat(40),
    });

    // 2. If receipt emission fails during tick disposition, pending + diagnostic error rows remain and sweep reconstructs it!
    file("recover-1", at(1));
    const rRef = store.lookupRef("recover-1")!;
    const lease = acquire(store, rRef.id, "builder-1", { token: "tok-builder-1", now: at(2), ttlMs: 60_000, newLeaseId: () => "lease-recover-1" });
    if (!lease.ok) throw Error("acquire");
    const rAuth = store.routeAuthorityFor(rRef.id, "builder");
    if (!rAuth?.ok) throw Error("route");
    const rRun = store.startRun({ taskRef: rRef.id, leaseId: lease.claim.leaseId, runner: "builder-1", branch: "so/recover-1", worktree: "/pool/r1", route: rAuth.stamp, now: at(2) });
    store.stampRun(rRun, { scopeDigest: store.getScope("recover-1")!.digest, baseRevision: "a".repeat(40) });
    store.recordOutcomeFacts(rRun, { headRevision: "d".repeat(40), handoff: "Built." });
    storeEvidence(store, root, rRun, "diff-stat", "diff-stat.json", Buffer.from(JSON.stringify({ filesTruncated: false, files: [{ path: "src/fix.ts" }] })), "terminal diff-stat", at(3), { captureStatus: "ok" });

    // Inject a transient failure ONLY on the final WORKER_DONE_ACTION write during disposeBuildOutcome.
    const origRecordAction = store.recordAction.bind(store);
    let failOnce = true;
    store.recordAction = (entry) => {
      if (failOnce && entry.action === WORKER_DONE_ACTION && entry.runId === rRun) {
        failOnce = false;
        throw new Error("simulated transient receipt write failure");
      }
      return origRecordAction(entry);
    };
    try {
      const disp2 = disposeBuildOutcome({
        store,
        policy: "tick",
        leaseId: lease.claim.leaseId,
        runId: rRun,
        taskId: "recover-1",
        taskRef: rRef.id,
        runner: "builder-1",
        repo,
        branch: "so/recover-1",
        origin: "ours",
        provider: "claude",
        model: "sonnet",
        worktreePath: "/pool/r1",
        evidenceRoot: root,
        clock: () => at(4),
      }, { ok: true, committed: true, summary: "Built", branch: "so/recover-1" });
      expect(disp2.kind).toBe("built");
    } finally {
      store.recordAction = origRecordAction;
    }

    // Receipt wasn't written yet, BUT pending + diagnostic failure are recorded (never silently lost!).
    expect(latestWorkerDoneReceiptForRun(store, rRun)).toBeNull();
    const diagRows = store.handle.prepare("SELECT action, detail FROM action_ledger WHERE run_id = ? AND source = 'work'").all(rRun) as Array<{ action: string; detail: string | null }>;
    expect(diagRows.some(r => r.action === "worker done receipt pending")).toBe(true);
    expect(diagRows.some(r => r.action === "worker done receipt error" && (r.detail ?? "").includes("simulated transient receipt write failure"))).toBe(true);

    // Assignment sweep reconstructs the missing receipt and wakes Lead with it!
    store.touchRunner("builder-1", at(5));
    await runLeadFollowPass({
      leadReadsRoutine,
      store,
      repos: () => [repo],
      evidenceRoot: root,
      clock: () => at(5),
      trigger: "sweep",
      provider: () => ({ config: {} as ChatConfig, key: null }),
      runTurn,
    });
    await pass(at(7));
    const rebuilt = latestWorkerDoneReceiptForRun(store, rRun);
    expect(rebuilt).toMatchObject({
      taskId: "recover-1",
      runId: rRun,
      outcome: "succeeded",
      files: ["src/fix.ts"],
      head: "d".repeat(40),
    });
    expect(asked.length).toBeGreaterThanOrEqual(1);
    expect(asked.some(turn => turn.context.includes("recover-1") && turn.context.includes("src/fix.ts"))).toBe(true);
  });

  test("C16: worker done receipt uses the run's sealed verification receipt command, never mutable liveVerifyCommand", () => {
    file("sealed-cmd-1", at(1));
    const ref = store.lookupRef("sealed-cmd-1")!;
    const lease = acquire(store, ref.id, "builder-1", { token: "tok-builder-1", now: at(2), ttlMs: 60_000, newLeaseId: () => "lease-sealed-1" });
    if (!lease.ok) throw Error("acquire");
    const auth = store.routeAuthorityFor(ref.id, "builder");
    if (!auth?.ok) throw Error("route");
    const runId = store.startRun({ taskRef: ref.id, leaseId: lease.claim.leaseId, runner: "builder-1", branch: "so/sealed-1", worktree: "/pool/c16", route: auth.stamp, now: at(2) });
    const baseSha = "a".repeat(40);
    const headSha = "e".repeat(40);
    store.stampRun(runId, { scopeDigest: store.getScope("sealed-cmd-1")!.digest, baseRevision: baseSha });
    store.recordOutcomeFacts(runId, { headRevision: headSha, handoff: "Done." });
    const origCmd = store.setVerifyCommand({ repo, command: "npm run test:original", timeoutMs: 60_000, approvedBy: "operator" }, at(1));
    storeEvidence(store, root, runId, "check-log", "check.log", Buffer.from("PASS\n"), "machine check log", at(3));
    sealVerificationReceipt(store, root, runId, headSha, origCmd, { configured: true, ran: true, exitCode: 0 }, at(3));
    store.recordRunCheck(runId, { status: "passed", exitCode: 0, suites: [] }, at(3));

    // Mutate the project's live verify command AFTER the run was verified!
    store.setVerifyCommand({ repo, command: "npm run test:mutated-later", timeoutMs: 60_000, approvedBy: "operator" }, at(4));

    const disp = disposeBuildOutcome({
      store,
      policy: "tick",
      leaseId: lease.claim.leaseId,
      runId,
      taskId: "sealed-cmd-1",
      taskRef: ref.id,
      runner: "builder-1",
      repo,
      branch: "so/sealed-1",
      origin: "ours",
      provider: "claude",
      model: "sonnet",
      worktreePath: "/pool/c16",
      evidenceRoot: root,
      clock: () => at(5),
    }, { ok: true, committed: true, summary: "Done", branch: "so/sealed-1" });
    expect(disp.kind).toBe("built");
    const receipt = latestWorkerDoneReceiptForRun(store, runId);
    expect(receipt?.checks.command).toBe("npm run test:original");
  });
});
