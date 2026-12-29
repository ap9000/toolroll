/**
 * Regression tests for all review1-findings.md joined-message, Stop, Take Back, delivery, quick-handoff, and
 * waiting-map issues, exercising the real Lead engine (`runLeadTurn`), `PersonalQueue`, `createPersonalQueueRuntime`,
 * `createCompanionChat`, `takeBackLeadMessage`, `leadChatOf`, and `leadBrowserMessages` with scripted providers.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { canTakeBackMessage, TAKE_BACK_SHARED_TURN_MESSAGE, takeBackLeadMessage } from "./chat-take-back.js";
import { createCompanionChat } from "./companion/chat.js";
import type { PairedDevicePrincipal } from "./companion/daemon.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, savePendingDevice } from "./companion/store.js";
import { credentialKeyOf, subscriptionCredentialKey } from "./converse.js";
import { leadChatOf } from "./engine-chat.js";
import {
  historyFor,
  LEAD_FAILURE_COPY,
  runLeadTurn,
} from "./lead.js";
import { takeJoinableMessages, type RunningTurnJoinMeta } from "./lead-join.js";
import { PersonalQueue } from "./lead-queue.js";
import { createPersonalQueueRuntime } from "./lead-queue-runtime.js";
import { quickLeadModel } from "./lead-route.js";
import { createLeadWorkLog, readLeadWork } from "./lead-work.js";
import { createLiveReply } from "./live-reply.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { addApprover, machineActing } from "./scope.js";
import { leadBrowserMessages, type ChatEnablement, type LiveTurn } from "./server/chat-projection.js";
import {
  LEAD_STOPPED_NOTICE,
  openStore,
  setLeadQuickAnswers,
  type ChatConfig,
  type LeadSession,
  type LeadThread,
  type Store,
} from "./store.js";
import type { SubscriptionLeadRequest, SubscriptionLeadRunner } from "./subscription-chat.js";

const T0 = new Date("2026-12-20T10:00:00.000Z");
const REPO = "/repo/alpha";
const API_KEY = "sk-ant-test-key-0000000000000000";
const TERMS = "a".repeat(64);
const REQ = (n: number) => n.toString(16).padStart(32, "0");
const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const ANTHROPIC_CFG: ChatConfig & { priceInMicrousd: number; priceOutMicrousd: number } = {
  provider: "anthropic-api",
  model: "claude-sonnet-4-6",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 25_000_000,
  priceInMicrousd: 2,
  priceOutMicrousd: 10,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
};

const CLAUDE_SUB_CFG: ChatConfig & { priceInMicrousd: number; priceOutMicrousd: number } = {
  provider: "claude-subscription",
  model: "opus",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 0,
  priceInMicrousd: 0,
  priceOutMicrousd: 0,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
};

function anthropicTextReply(text: string): Response {
  return new Response(
    JSON.stringify({
      type: "message",
      stop_reason: "end_turn",
      content: [{ type: "text", text }],
      usage: { input_tokens: 40, output_tokens: 20 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function anthropicToolReply(id: string, name: string, input: Record<string, unknown>, text = ""): Response {
  const content: unknown[] = [];
  if (text !== "") content.push({ type: "text", text });
  content.push({ type: "tool_use", id, name, input });
  return new Response(
    JSON.stringify({
      type: "message",
      stop_reason: "tool_use",
      content,
      usage: { input_tokens: 40, output_tokens: 20 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function makeAnswer2806(): string {
  const conclusion = " FINAL CONCLUSION: Keep all migration checks green before flipping traffic.";
  const prefix = "Migration step detail: verify schema compatibility, backfill indexes, and inspect replica lag. ";
  let out = "";
  while (out.length + prefix.length + conclusion.length <= 2_806) out += prefix;
  const pad = 2_806 - out.length - conclusion.length;
  out += "x".repeat(Math.max(0, pad)) + conclusion;
  if (out.length !== 2_806) throw new Error(`expected 2806 chars, got ${out.length}`);
  return out;
}

describe("review1 joined-message and Stop fixes", () => {
  let store: Store;
  let clockMs: number;
  const clock = () => new Date(clockMs);
  let alex: VerifiedApprover;

  const openSession = (who: VerifiedApprover, cfg: ChatConfig, key: string | null): LeadSession => {
    const credentialKey = key !== null && cfg.provider === "anthropic-api"
      ? credentialKeyOf("anthropic-api", key)
      : subscriptionCredentialKey("claude-subscription");
    const id = store.mintLeadSession({
      approver: who.name,
      approverGeneration: who.generation,
      credentialKey,
      ceilingMicrousd: 10_000_000,
      ceilingDigest: who.ceilingDigest,
      termsDigest: TERMS,
    }, clock());
    return store.getLeadSession(id)!;
  };

  const openThread = (who: VerifiedApprover): LeadThread => store.openLeadThread(who.name, who, clock()).thread;

  const pairPhone = (deviceId = "dev-review"): PairedDevicePrincipal => {
    loadOrCreateCompanionHostKeys(store.handle, clock());
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, {
      deviceId,
      accountName: "alex",
      deviceName: "iPhone",
      phoneStaticPub: Buffer.alloc(32, 1),
      deviceRelayPub: Buffer.alloc(32, 2),
      devicePsk: Buffer.alloc(32, 3),
      recoveryGeneration: identity.recoveryGeneration,
      accountGeneration: store.accountOf("alex")!.generation,
      createdAt: clock().toISOString(),
    });
    expect(activatePendingDevice(store, deviceId, clock())).toBe("activated");
    return {
      kind: "paired-device",
      deviceId,
      accountName: "alex",
      workspaceId: identity.id,
      recoveryGeneration: identity.recoveryGeneration,
      requestFromThisComputer: false,
    };
  };

  const makeCompanion = (queue: PersonalQueue, liveTurns: Map<number, LiveTurn>, cfg: ChatConfig = CLAUDE_SUB_CFG) => {
    const enablement = (): ChatEnablement => ({
      ok: true,
      billing: "subscription",
      config: cfg as ChatConfig & { provider: "claude-subscription" },
      key: null,
      keySource: null,
      price: null,
      credentialKey: subscriptionCredentialKey("claude-subscription"),
    });
    return createCompanionChat({
      runtime: {
        store,
        clock,
        managedRepos: () => [REPO],
        visible: r => r === REPO,
        chatEnablement: enablement,
        familyOf: task => store.taskFamilyOf(task, [REPO], false),
      },
      queue: { queue, kick: () => undefined },
      liveTurns,
      nowMs: () => clockMs,
      watchPollMs: 60_000,
    });
  };

  beforeEach(() => {
    store = openStore(":memory:");
    clockMs = T0.getTime();
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("add alex");
    store.setChatConfig(ANTHROPIC_CFG, "alex", T0);
    expect(fileTaskProposal(store, { id: "t-1", title: "Alpha task", repo: REPO, filedVia: "cli" }, T0).ok).toBe(true);
    const verified = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, [REPO], "personal");
    if (!verified.ok) throw new Error("standing");
    alex = verified.who;
  });

  afterEach(() => {
    store.close();
  });

  test("1 & 2 (HIGH 1 & HIGH 3): 2,806-char finished answer survives a failing joined step, settles truthfully, never auto-resends, and feeds full answer to next turn", async () => {
    store.setChatConfig(CLAUDE_SUB_CFG, "alex", T0);
    const queue = new PersonalQueue(store);
    const liveTurns = new Map<number, LiveTurn>();
    const phone = pairPhone("dev-h1");
    const chat = makeCompanion(queue, liveTurns, CLAUDE_SUB_CFG);

    const longAnswer = makeAnswer2806();
    expect(longAnswer.length).toBe(2_806);

    // Send opening question A from iPhone so it lives in lead_queue too.
    const sentA = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Write the full 2,806-char audit", idempotencyKey: UUID(1) }) as { message: number };
    let msgBId = 0;

    let subCalls = 0;
    const seenHistories: SubscriptionLeadRequest["history"][] = [];
    const subscriptionRunner: SubscriptionLeadRunner = async req => {
      seenHistories.push([...req.history]);
      subCalls++;
      if (subCalls === 1) {
        // Queue follow-up B from iPhone while A is running.
        const sentB = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Now verify rollback steps", idempotencyKey: UUID(2) }) as { message: number };
        msgBId = sentB.message;
        return {
          ok: true,
          answer: { text: longAnswer, calls: [], tokensIn: 100, tokensOut: 400, reportedCostMicrousd: null },
        };
      }
      if (subCalls === 2) {
        // Step 2 (for joined message B) fails with provider error!
        return { ok: false, problem: "status-500" };
      }
      return {
        ok: true,
        answer: { text: "Checked your earlier conclusion and rollback.", calls: [], tokensIn: 100, tokensOut: 50, reportedCostMicrousd: null },
      };
    };

    const runtime = createPersonalQueueRuntime({
      store,
      evidenceRoot: "/nowhere",
      clock,
      provider: () => ({ config: CLAUDE_SUB_CFG, key: null }),
      admittedReposFor: () => [REPO],
      contextStands: () => true,
      names: { project: p => p, modes: {} },
      subscriptionRunner,
    });

    await runtime.drain();
    expect(subCalls).toBe(2);

    const thread = store.liveLeadThreadFor("alex", { kind: "lead" })!;
    const messages = store.listLeadMessages(thread.id, 20);
    const assistant = messages.find(m => m.role === "assistant");
    expect(assistant).toBeDefined();
    const savedWork = readLeadWork(assistant!.work);
    expect(savedWork).not.toBeNull();
    // Full 2,806-char answer A is preserved whole (not lost, not truncated to 2,000!).
    const answerPart = savedWork!.parts.find(p => p.kind === "say");
    expect(answerPart?.kind === "say" ? answerPart.text : "").toBe(longAnswer);
    expect(answerPart?.kind === "say" ? answerPart.text.length : 0).toBe(2_806);
    expect(savedWork!.parts.map(p => p.kind)).toEqual(["say", "message"]);
    expect(savedWork!.parts[1]).toMatchObject({ kind: "message", message: msgBId, text: "Now verify rollback steps" });
    // True failure reason stays on the assistant row below B.
    expect(assistant!.text).toBe(LEAD_FAILURE_COPY.providerFailed);

    // Opening A got its answer -> answered; joined B got NO answer -> failed (delivered with no answer, NEVER answered, NEVER not_sent!).
    expect(queue.get(sentA.message)).toMatchObject({ status: "answered", error: null });
    expect(queue.get(msgBId)).toMatchObject({ status: "failed", error: LEAD_FAILURE_COPY.providerFailed });
    expect(queue.get(msgBId)!.turnId).not.toBeNull();

    // iPhone chatRead reflects exact truthful delivery for both A and B, and preserves full 2,806-char answer.
    const phoneRead = chat.chatRead(phone, { thread: { kind: "lead" } }) as {
      messages: { id: number; role: string; text: string; delivery?: { state: string; detail: string | null }; work?: { parts: { kind: string; text?: string }[] } }[];
    };
    expect(phoneRead.messages.find(m => m.id === sentA.message)?.delivery).toEqual({ state: "answered", detail: null });
    const phoneB = phoneRead.messages.find(m => m.id === msgBId);
    expect(phoneB?.delivery?.state).not.toBe("answered");
    expect(phoneB?.delivery?.state).not.toBe("not_sent");
    expect(phoneB?.delivery?.detail).toContain(LEAD_FAILURE_COPY.providerFailed);
    const phoneAsst = phoneRead.messages.find(m => m.role === "assistant")!;
    expect(phoneAsst.work?.parts[0]?.text).toBe(longAnswer);

    // Engine chat (Mac/TUI) never marks delivered-without-answer as "failed" (Not sent).
    const engineView = leadChatOf({
      room: "chat",
      session: null,
      leadName: "Lead",
      canSend: true,
      problem: null,
      project: null,
      messages,
      proposals: [],
      decisions: new Map(),
      pending: null,
      ask: null,
      asks: new Map(),
      queue: new Map(queue.forThread(thread.id).map(r => [r.message, r])),
    });
    const engineB = engineView.queued.find(q => q.id === msgBId);
    expect(engineB).toBeDefined();
    expect(engineB!.status).not.toBe("failed");
    expect(engineB!.detail).toBe(LEAD_FAILURE_COPY.providerFailed);

    // Never auto-resends B on subsequent drains!
    await runtime.drain();
    expect(subCalls).toBe(2);

    // Next turn (person explicitly sends again) receives the FULL 2,806-char earlier answer AND B in order!
    const nextHist = historyFor(store, thread.id);
    expect(nextHist).toEqual([
      { role: "operator", text: "Write the full 2,806-char audit" },
      { role: "assistant", text: longAnswer, calls: [] },
      { role: "operator", text: "Now verify rollback steps" },
      { role: "assistant", text: LEAD_FAILURE_COPY.providerFailed, calls: [] },
    ]);

    chat.chatSend(phone, { thread: { kind: "lead" }, text: "Now verify rollback steps", idempotencyKey: UUID(3) });
    await runtime.drain();
    expect(subCalls).toBe(3);
    const providerNext = seenHistories[2]!;
    expect(providerNext.some(h => h.role === "assistant" && h.text === longAnswer)).toBe(true);
    await runtime.close();
  });

  test("1 (HIGH 3): 2,806-char answer + two reordered follow-ups preserve full answer and exact join order across next turn history and all screens", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CFG, API_KEY);
    const thread = openThread(alex);
    const longAnswer = makeAnswer2806();

    let blueId = 0;
    let redId = 0;
    const bodies: string[] = [];
    let call = 0;
    const fetcher = (async (_url: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(String(init?.body ?? ""));
      call++;
      if (call === 1) {
        // Queue blue first, then red, then reorder red BEFORE blue!
        const qBlue = queue.sendOrQueue({
          approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
          thread: thread.id, text: "Use blue theme", requestId: REQ(10), context: null,
        }, clock());
        const qRed = queue.sendOrQueue({
          approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
          thread: thread.id, text: "Use red theme", requestId: REQ(11), context: null,
        }, clock());
        if (qBlue.kind !== "queued" || qRed.kind !== "queued") throw new Error("expected queued");
        blueId = qBlue.row.message;
        redId = qRed.row.message;
        expect(queue.reorder(alex, thread.id, [blueId, redId], [redId, blueId])).toBe(true);
        return anthropicTextReply(longAnswer);
      }
      if (call === 2) {
        return anthropicTextReply("Applied red first, then blue last.");
      }
      return anthropicTextReply("Blue came last, and the conclusion was about flipping traffic.");
    }) as typeof fetch;

    const first = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CFG, key: API_KEY,
      message: "Write the migration audit", fetcher, clock,
    });
    expect(first).toMatchObject({ ok: true, reply: "Applied red first, then blue last.", steps: 2 });

    // Saved work keeps the full 2,806-char answer and red BEFORE blue.
    const msgs = store.listLeadMessages(thread.id, 20);
    const asst = msgs.find(m => m.role === "assistant")!;
    const saved = readLeadWork(asst.work)!;
    expect(saved.parts).toEqual([
      { kind: "say", id: "s1", text: longAnswer, answer: true },
      { kind: "message", id: `m${redId}`, message: redId, text: "Use red theme" },
      { kind: "message", id: `m${blueId}`, message: blueId, text: "Use blue theme" },
    ]);

    // Browser and engine projections keep the full 2,806-char answer and exact order.
    const browserMsgs = leadBrowserMessages({
      messages: msgs, proposals: [], decisions: new Map(), pending: null, ask: null, asks: new Map(),
      queue: new Map(queue.forThread(thread.id).map(r => [r.message, r])),
    }, null);
    const browserAsst = browserMsgs.find(m => m.role === "assistant")!;
    expect(browserAsst.work?.parts[0]).toMatchObject({ kind: "say", text: longAnswer });
    expect(browserAsst.work?.parts.slice(1)).toEqual([
      { kind: "message", id: `m${redId}`, message: redId, text: "Use red theme" },
      { kind: "message", id: `m${blueId}`, message: blueId, text: "Use blue theme" },
    ]);

    // NEXT turn's history supplies the full 2,806-char answer AND red BEFORE blue!
    const nextHist = historyFor(store, thread.id);
    expect(nextHist).toEqual([
      { role: "operator", text: "Write the migration audit" },
      { role: "assistant", text: longAnswer, calls: [] },
      { role: "operator", text: "Use red theme" },
      { role: "operator", text: "Use blue theme" },
      { role: "assistant", text: "Applied red first, then blue last.", calls: [] },
    ]);

    // Also verify the actual provider HTTP wire body on the next turn!
    const second = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CFG, key: API_KEY,
      message: "Which instruction came last?", fetcher, clock,
    });
    expect(second).toMatchObject({ ok: true });
    const wireBody = bodies[2]!;
    expect(wireBody).toContain("FINAL CONCLUSION: Keep all migration checks green before flipping traffic.");
    expect(wireBody.indexOf("Use red theme")).toBeGreaterThan(-1);
    expect(wireBody.indexOf("Use blue theme")).toBeGreaterThan(wireBody.indexOf("Use red theme"));
  });

  test("3 (HIGH 4 & MEDIUM 2): Stop on Direct API keeps engine's fuller record over incomplete live view; early Stop leaves stopped notice", async () => {
    // Part A: Direct API Stop keeps engine's saved step-1 answer even though liveView.work never received direct API text.
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CFG, API_KEY);
    const thread = openThread(alex);
    const liveTurns = new Map<number, LiveTurn>();
    const liveWork = createLeadWorkLog({ asked: "Explain architecture" });
    const liveReply = createLiveReply({ asked: "Explain architecture" });
    const liveEntry: LiveTurn = { steps: [], done: false, ok: false, listeners: new Set(), startedAt: clockMs, reply: liveReply, work: liveWork };
    liveTurns.set(thread.id, liveEntry);

    const firstAnswer = makeAnswer2806();
    let followUpId = 0;
    let turnId = 0;
    let stepCall = 0;
    const phone = pairPhone("dev-stop-direct");
    // Use CLAUDE_SUB_CFG for companion chatStop's sendProblem check while running a direct Anthropic turn to test Stop directly
    // (or exercise flushRunningTurnWorkForStop / chatStop). Let's test through companion chatStop on a sub-enabled runtime AND verify direct API!
    // Wait: companion chatStop checks `isDirectChatProvider(config.provider)` in sendProblem, so let's simulate the exact server/chat.ts Stop path
    // AND companion chatStop with a fuller saved record!
    const fetcher = (async (): Promise<Response> => {
      stepCall++;
      if (stepCall === 1) {
        const q = queue.sendOrQueue({
          approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
          thread: thread.id, text: "Second question during direct API", requestId: REQ(20), context: null,
        }, clock());
        if (q.kind !== "queued") throw new Error("expected queued");
        followUpId = q.row.message;
        return anthropicTextReply(firstAnswer);
      }
      // Step 2: liveView.work has ONLY the joined message (no direct API text!), while engine saved firstAnswer + joined message.
      expect(liveWork.checkpoint(100).parts.map(p => p.kind)).toEqual(["message"]);
      // Trigger the exact server/chat.ts Stop sequence (flush via Stop helper -> failLiveLeadTurnsFor).
      const live = store.liveLeadTurnFor("alex")!;
      // Use companion chatStop on a subscription turn below; here verify store/lead-join Stop flush never lets liveView overwrite!
      const { flushRunningTurnWorkForStop } = await import("./lead-join.js");
      store.transact(() => {
        flushRunningTurnWorkForStop(store, live, clock(), liveWork.checkpoint(100));
        expect(store.failLiveLeadTurnsFor("alex", "stopped", clock(), true, live.id)).toBe(1);
      });
      return anthropicTextReply("Late reply after stop.");
    }) as typeof fetch;

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CFG, key: API_KEY,
      message: "Explain architecture",
      onAdmitted: id => { turnId = id; liveEntry.turn = id; },
      onProgress: event => { liveReply.push(event); liveWork.push(event); },
      fetcher, clock,
    });
    expect(outcome).toMatchObject({ ok: false, failed: "superseded", message: LEAD_STOPPED_NOTICE });
    const stoppedMsg = store.listLeadMessages(thread.id, 10).find(m => m.turn === turnId && m.role === "assistant")!;
    expect(stoppedMsg.text).toBe(LEAD_STOPPED_NOTICE);
    const saved = readLeadWork(stoppedMsg.work)!;
    // Full firstAnswer MUST survive Stop (NEVER overwritten by liveView's message-only checkpoint!).
    expect(saved.parts).toEqual([
      { kind: "say", id: "s1", text: firstAnswer, answer: true },
      { kind: "message", id: `m${followUpId}`, message: followUpId, text: "Second question during direct API" },
    ]);
    // Joined follow-up never got its answer -> not "answered".
    expect(queue.get(followUpId)).toMatchObject({ status: "failed", turnId, error: LEAD_STOPPED_NOTICE });

    // Part B (MEDIUM 2): Early Stop before first words or any tool call still saves "You stopped this answer."
    store.setChatConfig(CLAUDE_SUB_CFG, "alex", T0);
    const chat = makeCompanion(queue, liveTurns, CLAUDE_SUB_CFG);
    const earlySent = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Early stop test", idempotencyKey: UUID(21) }) as { message: number };
    const claim = queue.claimNext("personal:early", clock())!;
    const subSession = store.getLeadSession(claim.session)!;
    const subThread = store.getLeadThread(claim.thread)!;
    let earlyTurnId = 0;
    const earlyOutcome = await runLeadTurn({
      store, who: alex, session: subSession, thread: subThread, config: CLAUDE_SUB_CFG, key: null,
      message: claim.text, requestId: claim.requestId, queuedMessageId: claim.message,
      queueClaim: { message: claim.message, runner: claim.runner, generation: claim.generation },
      onAdmitted: id => { earlyTurnId = id; expect(queue.bindTurn(claim, id)).toBe(true); },
      subscriptionRunner: async () => {
        // Stop immediately before any words or tool calls!
        expect(chat.chatStop(phone, { thread: { kind: "lead" }, turn: earlyTurnId })).toBe(true);
        return { ok: false, problem: "timeout" };
      },
      clock,
    });
    expect(earlyOutcome).toMatchObject({ ok: false, failed: "superseded", message: LEAD_STOPPED_NOTICE });
    const phoneRead = chat.chatRead(phone, { thread: { kind: "lead" } }) as {
      messages: { id: number; role: string; text: string; delivery?: { state: string; detail: string | null } }[];
    };
    const earlyAsst = phoneRead.messages.find(m => m.role === "assistant" && m.text === LEAD_STOPPED_NOTICE);
    expect(earlyAsst).toBeDefined();
    const earlyOp = phoneRead.messages.find(m => m.id === earlySent.message)!;
    expect(earlyOp.delivery).toEqual({ state: "stopped", detail: LEAD_STOPPED_NOTICE });
  });

  test("4 (HIGH 2): Take Back is refused in plain words when the turn holds another message; waiting message can still be removed; single-message turn still takes back", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CFG, API_KEY);
    const thread = openThread(alex);
    let joinedId = 0;
    let step = 0;
    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CFG, key: API_KEY,
      message: "Question A",
      fetcher: (async (): Promise<Response> => {
        step++;
        if (step === 1) {
          const q = queue.sendOrQueue({
            approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
            thread: thread.id, text: "Joined question B", requestId: REQ(30), context: null,
          }, clock());
          if (q.kind !== "queued") throw new Error("expected queued");
          joinedId = q.row.message;
          return anthropicToolReply("c1", "propose_hold", { task: "t-1", reason: "Need review" }, "Checking.");
        }
        return anthropicTextReply("Answered both A and B.");
      }) as typeof fetch,
      clock,
    });
    expect(outcome).toMatchObject({ ok: true, reply: "Answered both A and B." });
    const beforeMsgs = store.listLeadMessages(thread.id, 20);
    const beforeProposals = store.listLeadProposals(thread.id);

    // Pressing Ctrl-Z (Take Back) on the joined message within 60s MUST be refused in plain words!
    const refused = takeBackLeadMessage(store, { approver: "alex", threadId: thread.id, messageId: joinedId, now: new Date(clockMs + 5_000) });
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.status).toBe(409);
      expect(refused.reason).toMatch(/another message/i);
    }
    // Original answer, both messages, and proposals stay intact!
    expect(store.listLeadMessages(thread.id, 20)).toEqual(beforeMsgs);
    expect(store.listLeadProposals(thread.id)).toEqual(beforeProposals);

    // Single-message turn still takes back normally.
    const single = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CFG, key: API_KEY,
      message: "Standalone question C",
      fetcher: (async () => anthropicTextReply("Answer C.")) as typeof fetch,
      clock: () => new Date(clockMs + 10_000),
    });
    expect(single).toMatchObject({ ok: true });
    const newestOp = store.listLeadMessages(thread.id, 20).filter(m => m.role === "operator").at(-1)!;
    // Shared-turn UI helper agrees: shared turn cannot be taken back, single-message turn can.
    expect(canTakeBackMessage(beforeMsgs, joinedId, clockMs + 5_000)).toBe(false);
    expect(canTakeBackMessage(store.listLeadMessages(thread.id, 20), newestOp.id, clockMs + 15_000)).toBe(true);
    const takenBack = takeBackLeadMessage(store, { approver: "alex", threadId: thread.id, messageId: newestOp.id, now: new Date(clockMs + 15_000) });
    expect(takenBack).toMatchObject({ ok: true, restoredText: "Standalone question C" });
    expect(store.listLeadMessages(thread.id, 20)).toEqual(beforeMsgs);

    // Waiting (unjoined) message CAN still be taken back without stopping the currently running turn!
    const live = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id,
      credentialKey: session.credentialKey, provider: "anthropic-api",
      reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000,
    }, new Date(clockMs + 20_000));
    if (!live.ok) throw new Error("live");
    const started = store.startLeadTurn(live.id, new Date(clockMs + 20_000));
    if (!started.ok) throw new Error("start");
    store.appendLeadMessage({ thread: thread.id, turn: live.id, role: "operator", text: "Running question D" }, new Date(clockMs + 20_000));
    const waiting = queue.sendOrQueue({
      approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
      thread: thread.id, text: "Still waiting E", requestId: REQ(31), context: null,
    }, new Date(clockMs + 21_000));
    if (waiting.kind !== "queued") throw new Error("expected queued");
    const takeWaiting = takeBackLeadMessage(store, {
      approver: "alex", threadId: thread.id, messageId: waiting.row.message, now: new Date(clockMs + 22_000),
    });
    expect(takeWaiting).toMatchObject({ ok: true, stoppedTurnId: null, restoredText: "Still waiting E" });
    expect(store.getLeadTurn(live.id)?.state).toBe("running");
    expect(queue.get(waiting.row.message)).toBeNull();
    expect(TAKE_BACK_SHARED_TURN_MESSAGE).toMatch(/another message/i);
  });

  test("2 (timeout): timed-out joined step preserves earlier finished 2,806-char answer and settles joined message as delivered with no answer", async () => {
    store.setChatConfig(CLAUDE_SUB_CFG, "alex", T0);
    const queue = new PersonalQueue(store);
    const liveTurns = new Map<number, LiveTurn>();
    const phone = pairPhone("dev-timeout");
    const chat = makeCompanion(queue, liveTurns, CLAUDE_SUB_CFG);
    const longAnswer = makeAnswer2806();

    const sentA = chat.chatSend(phone, { thread: { kind: "lead" }, text: "First question before timeout", idempotencyKey: UUID(70) }) as { message: number };
    let msgBId = 0;
    let calls = 0;
    const runtime = createPersonalQueueRuntime({
      store,
      evidenceRoot: "/nowhere",
      clock,
      provider: () => ({ config: CLAUDE_SUB_CFG, key: null }),
      admittedReposFor: () => [REPO],
      contextStands: () => true,
      names: { project: p => p, modes: {} },
      subscriptionRunner: async () => {
        calls++;
        if (calls === 1) {
          const sentB = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Follow-up that times out", idempotencyKey: UUID(71) }) as { message: number };
          msgBId = sentB.message;
          return { ok: true, answer: { text: longAnswer, calls: [], tokensIn: 50, tokensOut: 300, reportedCostMicrousd: null } };
        }
        return { ok: false, problem: "timeout", quiet: true };
      },
    });
    await runtime.drain();

    expect(calls).toBe(2);
    expect(queue.get(sentA.message)).toMatchObject({ status: "answered", error: null });
    expect(queue.get(msgBId)).toMatchObject({ status: "failed", error: LEAD_FAILURE_COPY.tooLong });
    expect(queue.get(msgBId)?.turnId).not.toBeNull();

    const read = chat.chatRead(phone, { thread: { kind: "lead" } }) as {
      messages: { id: number; role: string; text: string; delivery?: { state: string; detail: string | null }; work?: { parts: { kind: string; text?: string }[] } }[];
    };
    expect(read.messages.find(m => m.id === sentA.message)?.delivery).toEqual({ state: "answered", detail: null });
    expect(read.messages.find(m => m.id === msgBId)?.delivery).toEqual({ state: "no_answer", detail: LEAD_FAILURE_COPY.tooLong });
    const asst = read.messages.find(m => m.role === "assistant")!;
    expect(asst.work?.parts[0]?.text).toBe(longAnswer);
    await runtime.close();
  });

  test("5 (MEDIUM 1): iPhone says Not sent ONLY for a message that never reached a turn, never after timeout or provider error", async () => {
    store.setChatConfig(CLAUDE_SUB_CFG, "alex", T0);
    const queue = new PersonalQueue(store);
    const liveTurns = new Map<number, LiveTurn>();
    const phone = pairPhone("dev-m1");
    const chat = makeCompanion(queue, liveTurns, CLAUDE_SUB_CFG);

    const timedOutSent = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Will time out", idempotencyKey: UUID(40) }) as { message: number };
    const runtime = createPersonalQueueRuntime({
      store,
      evidenceRoot: "/nowhere",
      clock,
      provider: () => ({ config: CLAUDE_SUB_CFG, key: null }),
      admittedReposFor: () => [REPO],
      contextStands: () => true,
      names: { project: p => p, modes: {} },
      subscriptionRunner: async () => ({ ok: false, problem: "timeout", quiet: true }),
    });
    await runtime.drain();

    const afterTimeout = chat.chatRead(phone, { thread: { kind: "lead" } }) as {
      messages: { id: number; role: string; text: string; delivery?: { state: string; detail: string | null } }[];
    };
    const timedOutRow = afterTimeout.messages.find(m => m.id === timedOutSent.message)!;
    expect(timedOutRow.delivery?.state).not.toBe("not_sent");
    expect(timedOutRow.delivery?.state).not.toBe("answered");
    expect(timedOutRow.delivery).toEqual({ state: "no_answer", detail: LEAD_FAILURE_COPY.tooLong });

    // A message whose session ended BEFORE it ever reached a turn DOES say not_sent!
    const unsent = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Never admitted", idempotencyKey: UUID(41) }) as { message: number };
    const activeSession = store.activeLeadSession("alex")!;
    store.endLeadSession(activeSession.id, "test", clock());
    await runtime.drain();
    const unsentCheck = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Never admitted", idempotencyKey: UUID(41) }) as {
      delivery: { state: string; detail: string | null };
    };
    expect(unsentCheck.delivery.state).toBe("not_sent");
    expect(queue.get(unsent.message)?.turnId).toBeNull();
    await runtime.close();
  });

  test("6 (MEDIUM 3): message joining a quick-model turn that needs discovered tools hands off cleanly to main with work intact, no tool run twice, and narrowed authority", async () => {
    store.setChatConfig(CLAUDE_SUB_CFG, "alex", T0);
    setLeadQuickAnswers(store, true, "alex", T0);
    const quickModel = quickLeadModel(store);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, CLAUDE_SUB_CFG, null);
    const thread = openThread(alex);

    const seen: { model: string; toolNames: string[]; history: SubscriptionLeadRequest["history"] }[] = [];
    const toolExecutions: { tool: string; machine: boolean }[] = [];
    let joinedId = 0;
    let viewCalled = false;

    const subscriptionRunner: SubscriptionLeadRunner = async req => {
      seen.push({ model: req.model, toolNames: req.tools.map(t => t.name), history: [...req.history] });
      const callIdx = seen.length;
      if (callIdx === 1) {
        // Quick model step 1: runs a quick read tool `list_tasks` while follow-up queues.
        const q = queue.sendOrQueue({
          approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
          thread: thread.id, text: "What are the latest public GitHub commits?", requestId: REQ(50), context: null,
        }, clock());
        if (q.kind !== "queued") throw new Error("expected queued");
        joinedId = q.row.message;
        return {
          ok: true,
          answer: { text: "Checking tasks.", calls: [{ id: "q1", name: "list_tasks", args: {} }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null },
        };
      }
      if (callIdx === 2) {
        // Quick model step 2 sees joined GitHub question and calls find_tools -> MUST hand off to main!
        return {
          ok: true,
          answer: { text: "Looking for GitHub tool.", calls: [{ id: "q2", name: "find_tools", args: { query: "github commits" } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null },
        };
      }
      if (callIdx === 3) {
        // Main model step 1: sees prior list_tasks result AND joined GitHub question, calls find_tools.
        return {
          ok: true,
          answer: { text: "Finding GitHub tool on main.", calls: [{ id: "m1", name: "find_tools", args: { query: "github commits" } }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null },
        };
      }
      // Main model step 2: read_github MUST now be advertised in req.tools!
      return {
        ok: true,
        answer: { text: "One task is open and GitHub tool is now available.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null },
      };
    };

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: CLAUDE_SUB_CFG, key: null,
      message: "What is running?",
      view: () => { viewCalled = true; return { ok: true, body: {} }; },
      onProgress: event => {
        if (event.kind === "tool") toolExecutions.push({ tool: event.label, machine: machineActing() });
      },
      subscriptionRunner,
      clock,
    });

    expect(outcome).toMatchObject({ ok: true, reply: "One task is open and GitHub tool is now available." });
    expect(seen.map(s => s.model)).toEqual([quickModel, quickModel, "opus", "opus"]);
    // Main model step 1 received BOTH the already-run list_tasks tool result (not re-run!) AND the joined GitHub question!
    expect(seen[2]!.history.some(h => h.role === "tool" && h.name === "list_tasks")).toBe(true);
    expect(seen[2]!.history.some(h => h.role === "operator" && h.text === "What are the latest public GitHub commits?")).toBe(true);
    // Main model step 2 advertised `read_github` discovered by `find_tools`!
    expect(seen[3]!.toolNames).toContain("read_github");
    // `list_tasks` ran ONLY ONCE, and `find_tools` on main ran under machine actor (no extra authority)!
    expect(toolExecutions.filter(t => t.tool === "Listing tasks")).toHaveLength(1);
    const mainFindTools = toolExecutions.find(t => t.tool === "Finding the right tool");
    expect(mainFindTools).toEqual({ tool: "Finding the right tool", machine: true });
    expect(viewCalled).toBe(false);

    // Work so far AND the joined message stayed intact on the answering escalated turn.
    const finalTurn = (outcome as { turn: number }).turn;
    expect(store.getLeadTurn(finalTurn)?.route).toBe("escalated");
    expect(queue.get(joinedId)).toMatchObject({ status: "answered", turnId: finalTurn, error: null });
    const asst = store.listLeadMessages(thread.id, 10).find(m => m.role === "assistant")!;
    const work = readLeadWork(asst.work)!;
    expect(work.parts.some(p => p.kind === "message" && p.message === joinedId)).toBe(true);
    expect(work.parts.some(p => p.kind === "work" && p.calls.some(c => c.label.includes("task")))).toBe(true);
  });

  test("7 (MEDIUM 4): waiting map forgets a message when it joins, is removed, or stops waiting", async () => {
    const session = openSession(alex, ANTHROPIC_CFG, API_KEY);
    const thread = openThread(alex);
    const runtime = createPersonalQueueRuntime({
      store,
      evidenceRoot: "/nowhere",
      clock,
      provider: () => null,
      admittedReposFor: () => [REPO],
      contextStands: () => true,
      names: { project: p => p, modes: {} },
    });
    const waitingSize = () => (runtime as { waitingSize?: () => number }).waitingSize?.();

    // A browser-started live turn, so follow-ups wait and can join it.
    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id,
      credentialKey: session.credentialKey, provider: "anthropic-api",
      reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000,
    }, clock());
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, clock());
    if (!started.ok) throw new Error("start");
    // The queue leaves messages alone while the turn runs: chat is off in a gap between turns, which defers them.
    const between = async () => {
      const turnState = store.handle.prepare("UPDATE mate_turn SET state = ? WHERE id = ?");
      turnState.run("answered", opened.id);
      await runtime.drain();
      turnState.run("running", opened.id);
    };

    // Removing a deferred message forgets it immediately!
    const q2 = runtime.queue.sendOrQueue({
      approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
      thread: thread.id, text: "Will be removed", requestId: REQ(61), context: null,
    }, clock());
    if (q2.kind !== "queued") throw new Error("q2");
    await between();
    expect(waitingSize()).toBe(1);
    expect(runtime.queue.remove("alex", q2.row.message, clock())).toBe("removed");
    expect(waitingSize()).toBe(0);

    // Stopping waiting via session cancellation / take-back forgets it too!
    const q3 = runtime.queue.sendOrQueue({
      approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
      thread: thread.id, text: "Will stop waiting", requestId: REQ(62), context: null,
    }, clock());
    if (q3.kind !== "queued") throw new Error("q3");
    await between();
    expect(waitingSize()).toBe(1);
    expect(runtime.queue.cancelForSession(session.id, "Session ended.", clock())).toBe(1);
    expect(waitingSize()).toBe(0);

    const q1 = runtime.queue.sendOrQueue({
      approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
      thread: thread.id, text: "Will join", requestId: REQ(60), context: null,
    }, clock());
    if (q1.kind !== "queued") throw new Error("q1");
    await between();
    expect(waitingSize()).toBe(1);

    // Joining forgets it immediately!
    const meta: RunningTurnJoinMeta = {
      turnId: opened.id, generation: started.generation, approver: "alex", approverGeneration: alex.generation,
      session: session.id, thread: thread.id, ceilingDigest: alex.ceilingDigest,
      provider: ANTHROPIC_CFG.provider, model: ANTHROPIC_CFG.model, stepModel: ANTHROPIC_CFG.model,
      isQuick: false, channel: "console", automatic: false, context: null,
    };
    expect(takeJoinableMessages(store, { who: alex, meta, now: clock() }).map(m => m.message)).toEqual([q1.row.message]);
    expect(waitingSize()).toBe(0);

    await runtime.close();
  });
});
