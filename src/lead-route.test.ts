/** The quick-answer router (docs/plans/responsive-chat.md §8) and the lead's v158 step records: the routing rule, a
 * quick reply's read-only tools, escalation that discards a quick step's calls unrun, and what each step saves. */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openStore, leadQuickAnswersOn, setLeadQuickAnswers, type ChatConfig, type Store } from "./store.js";
import { fileTaskProposal } from "./proposal.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { subscriptionCredentialKey } from "./converse.js";
import { LEAD_FAILURE_COPY, leadFailureText, runLeadTurn } from "./lead.js";
import { PersonalQueue } from "./lead-queue.js";
import { astra, leadModels } from "../test/lead-effort.js";
import { LEAD_MAX_PROPOSALS_PER_TURN, LEAD_TOOL_SCHEMAS } from "./lead-tools.js";
import { QUICK_READ_TOOLS, modelName, quickLeadModel, quickQuestion, quickRoute, quickStepEscalates } from "./lead-route.js";
import { performSubscriptionLeadRequest, type SubscriptionLeadRequest, type SubscriptionLeadRunner } from "./subscription-chat.js";
import type { LeadProgress } from "./lead-progress.js";

const T0 = new Date("2026-11-08T12:00:00.000Z");
const REPO = "/repo/quick";
const CONFIG: ChatConfig = { provider: "claude-subscription", model: "opus", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0, updatedAt: T0.toISOString(), updatedBy: "alex" };
const replied = (text: string, calls: { id: string; name: string; args: Record<string, unknown> }[] = []) =>
  ({ ok: true as const, answer: { text, calls, tokensIn: 10, tokensOut: 5, reportedCostMicrousd: null } });

describe("which model answers (the routing rule)", () => {
  const route = (message: string, extra: Partial<Parameters<typeof quickRoute>[0]> = {}) => quickRoute({
    enabled: true, provider: "claude-subscription", mainModel: "opus", message, hasContext: false, hasReplyImage: false, askOpen: false,
    quickModel: "claude-sonnet-5-5", quickAllowed: true, ...extra }).route;

  test.each([
    ["what's running?", "fast"],
    ["What needs me", "fast"],
    ["status", "fast"],
    ["which tasks are ready?", "fast"],
    ["why did the payout guard fail?", "fast"],
    ["show my open tasks on toolroll", "fast"],
    ["How is the nightly flow doing", "fast"],
    ["is anything queued?", "fast"],
    // A state asked about stays quick; an act word in its plain form keeps the main model.
    ["why was it cancelled?", "fast"],
    ["what's merged today?", "fast"],
    ["can you fix the payout guard?", "default"],
    ["what should we merge first?", "default"],
    ["file a task for the webhook", "default"],
    ["cancel the nightly?", "default"],
    ["retry the failed one?", "default"],
    ["can you plan tomorrow?", "default"],
    ["please show the queue", "default"],
    ["what's left? also, release it", "default"],
    // Not a question at all, too long, or several lines.
    ["the nightly digest looks great", "default"],
    [`what ${"really ".repeat(40)}needs me?`, "default"],
    ["what's running?\nand what's queued?", "default"],
  ])("%s → %s", (message, expected) => { expect(route(message)).toBe(expected); });

  test("every other condition keeps the main model", () => {
    expect(route("what's running?", { enabled: false })).toBe("default");
    expect(route("what's running?", { provider: "codex-subscription" })).toBe("default");
    expect(route("what's running?", { provider: "anthropic-api" })).toBe("default");
    expect(route("what's running?", { quickAllowed: false })).toBe("default");
    expect(route("what's running?", { hasContext: true })).toBe("default");
    expect(route("what's running?", { hasReplyImage: true })).toBe("default");
    expect(route("what's running?", { askOpen: true })).toBe("default");
    expect(route("what's running?", { mainModel: "claude-sonnet-5-5" })).toBe("default");
  });

  test("a quick reply's tools are registered reads, and anything else escalates", () => {
    const registered = new Set(LEAD_TOOL_SCHEMAS.map(one => one.name));
    for (const name of QUICK_READ_TOOLS) {
      expect(registered.has(name)).toBe(true);
      expect(name).not.toMatch(/^(propose_|offer_|show_|remember|commit_to|ask_owner|release_commitment|refresh_|tidy_)/);
    }
    expect(QUICK_READ_TOOLS.has("find_tools")).toBe(false);
    expect(quickStepEscalates([{ name: "list_tasks" }, { name: "get_task" }])).toBe(false);
    for (const name of ["propose_task", "remember", "commit_to", "ask_owner", "show_card", "show_control", "find_tools", "propose_flow", "not_a_tool"]) {
      expect(quickStepEscalates([{ name: "list_tasks" }, { name }])).toBe(true);
    }
    expect(quickQuestion("")).toBe(false);
    expect(modelName("claude-sonnet-5-5")).toBe("Sonnet 5.5");
    expect(modelName("opus")).toBe("Opus");
  });
});

describe("a routed reply", () => {
  let store: Store;
  let who: VerifiedApprover;
  const clock = () => T0;
  beforeEach(() => {
    store = openStore(":memory:");
    store.saveApprover("alex", "h".repeat(64), T0);
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
    if (!verified.ok) throw new Error(verified.reason);
    who = verified.who;
    const filed = fileTaskProposal(store, { id: "q-1", title: "tighten the payout guard", repo: REPO, filedVia: "cli" }, T0);
    if (!filed.ok) throw new Error(filed.reason);
  });
  afterEach(() => { store.close(); vi.restoreAllMocks(); });

  const session = () => store.getLeadSession(store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: subscriptionCredentialKey("claude-subscription"),
    ceilingMicrousd: 0, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0))!;
  const thread = () => store.openLeadThread("alex", who.ceilingDigest, T0).thread;
  const steps = (turn: number) => store.handle.prepare("SELECT model, tools, failure_detail FROM chat_turn WHERE mate_turn = ? ORDER BY id").all(turn)
    .map(row => ({ model: row["model"], tools: row["tools"] === null ? null : JSON.parse(String(row["tools"])), detail: row["failure_detail"] }));
  const turnRow = (turn: number) => store.getLeadTurn(turn)!;

  test("switch off (the default): the main model answers with every tool, the route says so, and each step saves its tool names", async () => {
    expect(leadQuickAnswersOn(store)).toBe(false);
    const seen: SubscriptionLeadRequest[] = [];
    const runner: SubscriptionLeadRunner = async request => { seen.push(request); return seen.length === 1 ? replied("Looking.", [{ id: "a", name: "list_tasks", args: {} }, { id: "b", name: "recap", args: {} }]) : replied("One task is waiting."); };
    const outcome = await runLeadTurn({ store, who, session: session(), thread: thread(), config: CONFIG, key: null, message: "what's running?", subscriptionRunner: runner, clock });
    if (!outcome.ok || outcome.replayed) throw new Error("no answer");
    expect(seen.map(one => one.model)).toEqual(["opus", "opus"]);
    expect(seen[0]!.tools.some(one => one.name === "propose_task")).toBe(true);
    expect(turnRow(outcome.turn).route).toBe("default");
    expect(steps(outcome.turn)).toEqual([{ model: "opus", tools: ["list_tasks", "recap"], detail: null }, { model: "opus", tools: [], detail: null }]);
    expect(outcome.activity).not.toMatch(/answered by|moved to/);
  });

  test("switch on, a read question: the faster model answers with reads only, and the reply says which model answered", async () => {
    setLeadQuickAnswers(store, true, "alex", T0);
    const quick = quickLeadModel(store);
    const seen: SubscriptionLeadRequest[] = [];
    const runner: SubscriptionLeadRunner = async request => { seen.push(request); return seen.length === 1 ? replied("Looking.", [{ id: "a", name: "list_tasks", args: {} }]) : replied("One task is waiting."); };
    const outcome = await runLeadTurn({ store, who, session: session(), thread: thread(), config: CONFIG, key: null, message: "what's running?", subscriptionRunner: runner, clock });
    if (!outcome.ok || outcome.replayed) throw new Error("no answer");
    expect(seen.map(one => one.model)).toEqual([quick, quick]);
    for (const request of seen) for (const tool of request.tools) expect(QUICK_READ_TOOLS.has(tool.name) || tool.name === "find_tools").toBe(true);
    expect(seen[0]!.tools.some(one => one.name === "find_tools")).toBe(true);
    expect(turnRow(outcome.turn).route).toBe("fast");
    expect(steps(outcome.turn).map(one => one.model)).toEqual([quick, quick]);
    expect(outcome.activity).toContain(`answered by ${modelName(quick)}`);
  });

  test("a persistent Lead cannot gain tools or draft a sixth proposal", async () => {
    leadModels();
    const provider = "codex-subscription";
    const tools: string[][] = [];
    for (const effort of [null, "persistent"] as const) {
      const live = store.getLeadSession(store.mintLeadSession({ approver: "alex", approverGeneration: who.generation,
        credentialKey: subscriptionCredentialKey(provider), ceilingMicrousd: 0, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0))!;
      let automatic: readonly string[] = [];
      await runLeadTurn({ store, who, session: live, thread: thread(), config: { ...CONFIG, provider, model: astra, effort },
        key: null, message: "Status", automatic: true, effort: "low", clock, subscriptionRunner: request =>
          performSubscriptionLeadRequest(request, async (_, args) => {
            automatic = args;
            return { code: 1, stdout: "", stderr: "", timedOut: false, notFound: false };
          }) });
      expect(automatic).toContain(astra);
      expect(automatic.some(arg => arg.startsWith("model_reasoning_effort="))).toBe(false);
      const calls = Array.from({ length: 6 }, (_, i) => ({ id: "h" + i, name: "propose_hold", args: { task: "q-1", reason: "reason " + i } }));
      const seen: SubscriptionLeadRequest[] = [];
      const out = await runLeadTurn({ store, who, session: live, thread: thread(), config: { ...CONFIG, provider, model: astra, effort },
        key: null, message: "Hold everything", clock, subscriptionRunner: async request => {
          seen.push(request);
          return seen.length === 1 ? replied("", calls.slice(0, 4)) : seen.length === 2 ? replied("", calls.slice(4)) : replied("Done.");
        } });
      expect(out).toMatchObject({ ok: true, proposals: LEAD_MAX_PROPOSALS_PER_TURN });
      expect(JSON.stringify(seen[2]?.history)).toContain("already holds " + LEAD_MAX_PROPOSALS_PER_TURN + " proposals");
      tools.push(seen.flatMap(step => step.tools.map(one => one.name)));
      for (const [index, step] of seen.entries()) {
        expect(step.effort ?? null).toBe(effort);
        expect(step.system).not.toContain("must answer within");
        if (effort) expect(step.stepBudget).toContain("4.00 minutes and " + (8 - index) + " steps");
      }
    }
    expect(tools[0]).toEqual(tools[1]);
  });

  test.each([null, "high"] as const)("a quick step that asks to change something: quick finishes its reply and hands off to main as a new reply (no mid-reply model/effort switch) with %s", async effort => {
    setLeadQuickAnswers(store, true, "alex", T0);
    const quick = quickLeadModel(store);
    const seen: SubscriptionLeadRequest[] = [];
    const events: LeadProgress[] = [];
    const liveThread = thread();
    const runner: SubscriptionLeadRunner = async request => {
      seen.push(request);
      if (seen.length === 1) return replied("I'll file it.", [{ id: "r", name: "list_tasks", args: {} }, { id: "p", name: "propose_task", args: { repo: "repo-1", title: "x", goal: "y" } }]);
      return replied("Nothing to change.");
    };
    const requestId = "a".repeat(32);
    const liveSession = session();
    const outcome = await runLeadTurn({ store, who, session: liveSession, thread: liveThread, config: { ...CONFIG, effort }, key: null, message: "what's running?", requestId, subscriptionRunner: runner, clock, onProgress: event => events.push(event) });
    if (!outcome.ok || outcome.replayed) throw new Error("no answer");
    expect(seen.map(one => ({ model: one.model, effort: one.effort }))).toEqual([
      { model: quick, effort: "low" },
      { model: "opus", effort: effort ?? "medium" },
    ]);
    // The discarded step left nothing behind: no proposal, no tool step shown, and the next request's history never saw its calls.
    expect(outcome.proposals).toBe(0);
    expect(store.listLeadProposals(liveThread.id)).toEqual([]);
    expect(events.some(one => one.kind === "tool")).toBe(false);
    expect(seen[1]!.history.some(one => one.role !== "operator")).toBe(false);
    expect(seen[1]!.tools.some(one => one.name === "propose_task")).toBe(true);
    // Two distinct replies: quick finished its own reply (fixed model+effort), and main answered in a new reply.
    const turns = store.handle.prepare("SELECT id, route, state FROM mate_turn WHERE thread = ? ORDER BY id").all(liveThread.id) as { id: number; route: string; state: string }[];
    expect(turns).toHaveLength(2);
    const [quickTurn, mainTurn] = turns as [{ id: number; route: string; state: string }, { id: number; route: string; state: string }];
    expect(quickTurn).toMatchObject({ route: "fast", state: "answered" });
    expect(mainTurn).toMatchObject({ id: outcome.turn, route: "escalated", state: "answered" });
    expect(steps(quickTurn.id)).toEqual([{ model: quick, tools: ["list_tasks", "propose_task"], detail: null }]);
    expect(steps(mainTurn.id)).toEqual([{ model: "opus", tools: [], detail: null }]);
    // Operator message appears once (no duplicate on handoff), and the replay receipt points at the answering main reply.
    expect(store.listLeadMessages(liveThread.id, 10).map(one => ({ role: one.role, text: one.text }))).toEqual([
      { role: "operator", text: "what's running?" },
      { role: "assistant", text: "Nothing to change." },
    ]);
    expect(store.leadRequestReceipt(liveSession.id, requestId)?.turn).toBe(mainTurn.id);
    expect(outcome.activity).toContain("moved to Opus");
  });

  test("quick→main handoff never marks quick answered before main takes over: revalidation refusal, concurrent admission, and crash leave the reply answerable", async () => {
    setLeadQuickAnswers(store, true, "alex", T0);
    const liveSession = session();
    const liveThread = thread();
    const queue = new PersonalQueue(store);
    const requestId = "b".repeat(32);
    // Briefly hold a turn open so sendOrQueue enqueues into lead_queue, then close it so claimNext can run.
    const filler = store.openLeadTurn({
      approver: "alex",
      session: liveSession.id,
      thread: liveThread.id,
      credentialKey: liveSession.credentialKey,
      reservedMicrousd: 0,
      dailyTurns: 50,
      weeklyCeilingMicrousd: 0,
      deadlineMs: 60_000,
    }, T0);
    if (!filler.ok) throw new Error("filler turn failed");
    const queued = queue.sendOrQueue({
      approver: "alex",
      approverGeneration: who.generation,
      session: liveSession.id,
      ceilingDigest: who.ceilingDigest,
      thread: liveThread.id,
      text: "what's running?",
      requestId,
      context: null,
    }, T0);
    store.finalizeLeadTurn(filler.id, store.getLeadTurn(filler.id)!.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "prior", activity: "" } }, T0);
    if (queued.kind !== "queued") throw new Error("expected queued");
    const claim = queue.claimNext("runner-1", T0);
    if (claim === null) throw new Error("expected claim");

    // Quick step 1 asks for a write tool -> escalates to main.
    // During main's pre-admission revalidate(), inspect DB state:
    //  1) quickTurn must STILL be running (NOT answered with no answer),
    //  2) a concurrent openLeadTurn must be refused ("concurrent"),
    //  3) returning { ok: false } must fail quickTurn (NEVER leave it "answered"),
    //     so lead_queue.reconcile() does NOT settle it as "answered" and a new reply succeeds.
    let revalCalls = 0;
    let quickStateDuringHandoff: string | undefined;
    let concurrentDuringHandoff: unknown;
    const outcome = await runLeadTurn({
      store,
      who,
      session: liveSession,
      thread: liveThread,
      config: CONFIG,
      key: null,
      message: "what's running?",
      requestId,
      queuedMessageId: claim.message,
      queueClaim: { message: claim.message, runner: claim.runner, generation: claim.generation },
      onAdmitted: turnId => {
        if (!queue.bindTurn(claim, turnId)) throw new Error("bindTurn failed");
      },
      subscriptionRunner: async () => replied("I'll file it.", [{ id: "p", name: "propose_task", args: { repo: "repo-1", title: "x", goal: "y" } }]),
      revalidate: async () => {
        revalCalls++;
        // Calls 1..3 are inside quick (pre-admit, pre-step-1, post-step-1); call 4 is main's pre-admit check.
        if (revalCalls === 4) {
          const rows = store.handle.prepare("SELECT id, state FROM mate_turn WHERE thread = ? AND id > ? ORDER BY id").all(liveThread.id, filler.id) as { id: number; state: string }[];
          quickStateDuringHandoff = rows[0]?.state;
          concurrentDuringHandoff = store.openLeadTurn({
            approver: "alex",
            session: liveSession.id,
            thread: liveThread.id,
            credentialKey: liveSession.credentialKey,
            reservedMicrousd: 0,
            dailyTurns: 50,
            weeklyCeilingMicrousd: 0,
            deadlineMs: 60_000,
          }, T0);
          return { ok: false, reason: "projects-changed" as const };
        }
        return { ok: true as const };
      },
      clock,
    });

    expect(outcome.ok).toBe(false);
    expect(quickStateDuringHandoff).toBe("running");
    expect(concurrentDuringHandoff).toEqual({ ok: false, reason: "concurrent" });

    // No turn in the thread may be marked "answered" without an assistant message!
    const turnsAfterRefusal = store.handle.prepare("SELECT id, route, state FROM mate_turn WHERE thread = ? AND id > ? ORDER BY id").all(liveThread.id, filler.id) as { id: number; route: string; state: string }[];
    expect(turnsAfterRefusal).toHaveLength(1);
    expect(turnsAfterRefusal[0]!.state).toBe("failed");
    expect(store.listLeadMessages(liveThread.id, 10).some(m => m.turn === turnsAfterRefusal[0]!.id && m.role === "assistant")).toBe(false);

    // Queue reconciliation must NOT treat the refused handoff as "answered".
    queue.reconcile(T0, 60_000);
    expect(queue.get(claim.message)?.status).toBe("failed");

    // The thread remains answerable immediately afterwards.
    const retry = await runLeadTurn({
      store,
      who,
      session: liveSession,
      thread: liveThread,
      config: CONFIG,
      key: null,
      message: "what's running?",
      requestId: "c".repeat(32),
      subscriptionRunner: async () => replied("Everything is quiet."),
      clock,
    });
    expect(retry).toMatchObject({ ok: true, reply: "Everything is quiet." });
    if (!retry.ok || retry.replayed) throw new Error("expected answered retry");

    // Crash / thrown error before main admission commits must also NEVER leave quick answered.
    let crashRevals = 0;
    await expect(runLeadTurn({
      store,
      who,
      session: liveSession,
      thread: liveThread,
      config: CONFIG,
      key: null,
      message: "what's running?",
      requestId: "d".repeat(32),
      subscriptionRunner: async () => replied("Need write.", [{ id: "p", name: "propose_task", args: { repo: "repo-1", title: "x", goal: "y" } }]),
      revalidate: async () => {
        crashRevals++;
        if (crashRevals === 4) throw new Error("simulated crash before main admission");
        return { ok: true as const };
      },
      clock,
    })).rejects.toThrow("simulated crash before main admission");
    const crashTurns = store.handle.prepare("SELECT id, state FROM mate_turn WHERE thread = ? AND id > ? ORDER BY id").all(liveThread.id, retry.turn) as { id: number; state: string }[];
    expect(crashTurns).toHaveLength(1);
    expect(crashTurns[0]!.state).toBe("failed");
    expect(store.listLeadMessages(liveThread.id, 20).some(m => m.turn === crashTurns[0]!.id && m.role === "assistant")).toBe(false);
    // Sweeping stale turns (or immediate failure) leaves no live blocker and lets a retry answer.
    store.sweepStaleLeadTurns(new Date(T0.getTime() + 10 * 60_000));
    const afterCrash = await runLeadTurn({
      store,
      who,
      session: liveSession,
      thread: liveThread,
      config: CONFIG,
      key: null,
      message: "what's running?",
      requestId: "e".repeat(32),
      subscriptionRunner: async () => replied("Recovered cleanly."),
      clock: () => new Date(T0.getTime() + 10 * 60_000),
    });
    expect(afterCrash).toMatchObject({ ok: true, reply: "Recovered cleanly." });
    if (!afterCrash.ok || afterCrash.replayed) throw new Error("expected answered afterCrash");

    // Session ending before main admission commits must fail quick (never mark it answered with no answer).
    let endRevals = 0;
    const endedOutcome = await runLeadTurn({
      store,
      who,
      session: liveSession,
      thread: liveThread,
      config: CONFIG,
      key: null,
      message: "what's running?",
      requestId: "f".repeat(32),
      subscriptionRunner: async () => replied("Need write.", [{ id: "p", name: "propose_task", args: { repo: "repo-1", title: "x", goal: "y" } }]),
      revalidate: async () => {
        endRevals++;
        if (endRevals === 4) {
          store.handle.prepare("UPDATE lead_session SET ended_at = ? WHERE id = ?").run(T0.toISOString(), liveSession.id);
        }
        return { ok: true as const };
      },
      clock: () => new Date(T0.getTime() + 11 * 60_000),
    });
    expect(endedOutcome.ok).toBe(false);
    const endedTurns = store.handle.prepare("SELECT id, state FROM mate_turn WHERE thread = ? AND id > ? ORDER BY id").all(liveThread.id, afterCrash.turn) as { id: number; state: string }[];
    expect(endedTurns).toHaveLength(1);
    expect(endedTurns[0]!.state).toBe("failed");
    expect(store.listLeadMessages(liveThread.id, 30).some(m => m.turn === endedTurns[0]!.id && m.role === "assistant")).toBe(false);
  });

  test("context, an open question, or a policy that refuses the faster model keep the main model", async () => {
    setLeadQuickAnswers(store, true, "alex", T0);
    const models: string[] = [];
    const runner: SubscriptionLeadRunner = async request => { models.push(request.model); return replied("Fine."); };
    const withContext = await runLeadTurn({ store, who, session: session(), thread: thread(), config: CONFIG, key: null, message: "what's running?", context: "Task q-1 is open on this page.", subscriptionRunner: runner, clock });
    if (!withContext.ok || withContext.replayed) throw new Error("no answer");
    expect(turnRow(withContext.turn).route).toBe("default");

    // The thread's newest reply asked a question: the next message may be its answer.
    const asked = thread();
    const asking = await runLeadTurn({ store, who, session: session(), thread: asked, config: CONFIG, key: null, message: "file the webhook task", clock,
      subscriptionRunner: async request => request.history.some(one => one.role === "tool") ? replied("Which project?") : replied("Asking.", [{ id: "q", name: "ask_owner", args: { question: "Which project?", options: ["quick", "other"] } }]) });
    if (!asking.ok || asking.replayed) throw new Error("no answer");
    expect(store.leadAsk(asking.turn)).not.toBeNull();
    const answer = await runLeadTurn({ store, who, session: session(), thread: asked, config: CONFIG, key: null, message: "which one is quicker?", subscriptionRunner: runner, clock });
    if (!answer.ok || answer.replayed) throw new Error("no answer");
    expect(turnRow(answer.turn).route).toBe("default");

    const quick = quickLeadModel(store);
    vi.spyOn(store, "agentPolicyRefusal").mockImplementation((_provider, model) => model === quick ? "not allowed" : null);
    const refused = await runLeadTurn({ store, who, session: session(), thread: thread(), config: CONFIG, key: null, message: "what's running?", subscriptionRunner: runner, clock });
    if (!refused.ok || refused.replayed) throw new Error("no answer");
    expect(turnRow(refused.turn).route).toBe("default");
    expect(models.every(one => one === "opus")).toBe(true);
  });
});

describe("a failed reply saves its exact cause (v158)", () => {
  let store: Store;
  let who: VerifiedApprover;
  beforeEach(() => {
    store = openStore(":memory:");
    store.saveApprover("alex", "h".repeat(64), T0);
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO]);
    if (!verified.ok) throw new Error(verified.reason);
    who = verified.who;
  });
  afterEach(() => store.close());
  const fails = async (problem: { ok: false; problem: string; quiet?: boolean }) => {
    const session = store.getLeadSession(store.mintLeadSession({ approver: "alex", approverGeneration: who.generation, credentialKey: subscriptionCredentialKey("claude-subscription"),
      ceilingMicrousd: 0, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) }, T0))!;
    const outcome = await runLeadTurn({ store, who, session, thread: store.openLeadThread("alex", who.ceilingDigest, T0).thread, config: CONFIG, key: null, message: "what's running?", subscriptionRunner: async () => problem, clock: () => T0 });
    if (outcome.ok || !("turn" in outcome)) throw new Error("expected a failed turn");
    const turn = store.getLeadTurn(outcome.turn)!;
    const step = store.handle.prepare("SELECT failure_detail FROM chat_turn WHERE mate_turn = ?").get(outcome.turn)!;
    return { turn, live: outcome.message, step: step["failure_detail"] };
  };

  test.each([
    [{ ok: false as const, problem: "not-found" }, "provider-error", "not-installed", LEAD_FAILURE_COPY.notInstalled],
    [{ ok: false as const, problem: "sign-in" }, "provider-error", "sign-in", LEAD_FAILURE_COPY.signIn],
    [{ ok: false as const, problem: "status-1" }, "provider-error", null, LEAD_FAILURE_COPY.providerFailed],
    [{ ok: false as const, problem: "session-crashed" }, "provider-error", null, LEAD_FAILURE_COPY.providerFailed],
    [{ ok: false as const, problem: "bad-tool-call" }, "malformed-reply", null, LEAD_FAILURE_COPY.unreadable],
    [{ ok: false as const, problem: "not-json" }, "malformed-reply", null, LEAD_FAILURE_COPY.unreadable],
    [{ ok: false as const, problem: "malformed-reply" }, "malformed-reply", null, LEAD_FAILURE_COPY.unreadable],
    [{ ok: false as const, problem: "timeout", quiet: true }, "timeout", "timeout-silent", LEAD_FAILURE_COPY.tooLong],
    [{ ok: false as const, problem: "timeout", quiet: false }, "timeout", "timeout-output", LEAD_FAILURE_COPY.tooLong],
    [{ ok: false as const, problem: "timeout" }, "timeout", null, LEAD_FAILURE_COPY.tooLong],
  ])("%j → %s / %s", async (problem, reason, detail, words) => {
    const { turn, step, live } = await fails(problem);
    expect(live).toBe(words);
    expect(turn.failureReason).toBe(reason);
    expect(turn.failureDetail).toBe(detail);
    expect(step).toBe(detail);
    // What a page reads back after a restart is the same words the person saw live.
    expect(leadFailureText(turn.failureReason, turn.failureDetail ?? null)).toBe(words);
  });

  test("subscription diagnostics keep only the fixed problem code", async () => {
    const log = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await fails({ ok: false, problem: "bad-tool-call" });
      await fails({ ok: false, problem: "status-1 /Users/private/credentials" });
      const lines = log.mock.calls.map(([line]) => String(line)).filter(line => line.includes("lead.subscription-failed"));
      expect(lines).toEqual([expect.stringMatching(/problem=bad-tool-call\s*$/), expect.stringMatching(/problem=unknown\s*$/)]);
      expect(lines.join("")).not.toContain("private");
    } finally {
      log.mockRestore();
    }
  });

  test("a failure without a saved detail makes no sign-in claim", () => {
    expect(leadFailureText("provider-error")).toBe(LEAD_FAILURE_COPY.providerFailed);
    expect(leadFailureText("provider-error", null)).toBe(LEAD_FAILURE_COPY.providerFailed);
  });
});

describe("toolroll config set|clear|show quick-answers (the Settings switch's twin)", () => {
  test("an instance operator turns it on and off with their password; a wrong one changes nothing", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { runOperate, EXIT } = await import("./operate.js");
    const base = mkdtempSync(join(tmpdir(), "toolroll-quick-"));
    const db = join(base, "orders.db");
    let lines: string[] = [];
    const run = (argv: string[]) => { lines = []; const [command = "", ...rest] = argv; return runOperate(command, rest, line => lines.push(line), { databaseFile: db }); };
    const payload = () => JSON.parse(lines.slice(lines.findLastIndex(line => line.startsWith("{"))).join("\n"));
    try {
      expect(await run(["approver", "add", "alex", "--json"])).toBe(EXIT.ok);
      const token = payload().token as string;
      expect(await run(["config", "show", "quick-answers", "--json"])).toBe(EXIT.ok);
      expect(payload().quickAnswers.on).toBe(false);
      expect(await run(["config", "set", "quick-answers", "--as", "alex", "--token", "wrong", "--json"])).toBe(EXIT.refused);
      expect(await run(["config", "set", "quick-answers", "--as", "alex", "--token", token, "--json"])).toBe(EXIT.ok);
      expect(payload().quickAnswers).toMatchObject({ on: true });
      const store = openStore(db);
      expect(leadQuickAnswersOn(store)).toBe(true);
      store.close();
      expect(await run(["config", "clear", "quick-answers", "--as", "alex", "--token", token, "--json"])).toBe(EXIT.ok);
      expect(payload().quickAnswers.on).toBe(false);
      expect(await run(["config", "set", "quick-answers", "--repo", base, "--as", "alex", "--token", token, "--json"])).toBe(EXIT.usage);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});
