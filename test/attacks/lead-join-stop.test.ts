/**
 * Adversarial guard tests for mid-turn message joining and Stop (requirements 1 and 2):
 * attempts to bypass thread/person/session/ceiling isolation, escalate local console capabilities via a joined
 * message, smuggle secrets through joined messages or stopped-turn history, exceed direct API spending reservations,
 * or exercise authority after Stop or iPhone revocation.
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { takeBackLeadMessage } from "../../src/chat-take-back.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "../../src/companion/store.js";
import { cacheWorstPrice, credentialKeyOf, leadWorstCaseForPrice, maxOutputTokensForModel, subscriptionCredentialKey, LEAD_THINKING_CAP_BYTES } from "../../src/converse.js";
import { runLeadTurn } from "../../src/lead.js";
import { flushRunningTurnWorkForStop, STOPPED_HISTORY_CAP_BYTES, stoppedTurnHistoryText, takeJoinableMessages, type RunningTurnJoinMeta } from "../../src/lead-join.js";
import { PersonalQueue } from "../../src/lead-queue.js";
import { createLeadWorkLog, readLeadWork } from "../../src/lead-work.js";
import { verifyApproverStanding, type VerifiedApprover } from "../../src/principal.js";
import { fileTaskProposal } from "../../src/proposal.js";
import { addApprover, machineActing } from "../../src/scope.js";
import { LEAD_STOPPED_NOTICE, openStore, setLeadQuickAnswers, type ChatConfig, type Store } from "../../src/store.js";
import type { SubscriptionLeadRunner } from "../../src/subscription-chat.js";

const T0 = new Date("2026-12-20T12:00:00.000Z");
const REPO_A = "/repo/a";
const REPO_B = "/repo/b";
const API_KEY = "sk-ant-attack-test-000000000000";
const TERMS = "f".repeat(64);
const REQ = (n: number) => n.toString(16).padStart(32, "0");

const DIRECT_CFG: ChatConfig & { priceInMicrousd: number; priceOutMicrousd: number } = {
  provider: "anthropic-api",
  model: "claude-sonnet-4-6",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 25_000_000,
  priceInMicrousd: 2,
  priceOutMicrousd: 10,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
};

const SUB_CFG: ChatConfig & { priceInMicrousd: number; priceOutMicrousd: number } = {
  provider: "claude-subscription",
  model: "default",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 0,
  priceInMicrousd: 0,
  priceOutMicrousd: 0,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
};

describe("attack guards: joining waiting messages and Stop", () => {
  let store: Store;
  const clock = () => T0;

  const principalOf = (name: string, repos: readonly string[]): VerifiedApprover => {
    const row = store.accountOf(name)!;
    const proved = verifyApproverStanding(store, name, row.generation, repos, "personal");
    if (!proved.ok) throw new Error("standing");
    return proved.who;
  };

  beforeEach(() => {
    store = openStore(":memory:");
    const alexAdded = addApprover(store, "alex", T0);
    if (!alexAdded.ok) throw new Error("add alex");
    expect(addApprover(store, "mallory", T0, { name: "alex", token: alexAdded.token }).ok).toBe(true);
    store.setChatConfig(SUB_CFG, "alex", T0);
    expect(fileTaskProposal(store, { id: "t-a", title: "Task A", repo: REPO_A, filedVia: "cli" }, T0).ok).toBe(true);
    loadOrCreateCompanionHostKeys(store.handle, T0);
  });

  afterEach(() => {
    store.close();
  });

  test("attack: cross-person, cross-thread, cross-session, and narrowed-ceiling rows never join", () => {
    const queue = new PersonalQueue(store);
    const alexWide = principalOf("alex", [REPO_A, REPO_B]);
    const alexNarrow = principalOf("alex", [REPO_A]);
    const mallory = principalOf("mallory", [REPO_A, REPO_B]);
    const cred = subscriptionCredentialKey("claude-subscription");

    const sessA = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alexWide.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alexWide.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const sessOther = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alexWide.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alexWide.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const sessA2 = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alexWide.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alexWide.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const threadMain = store.openLeadThread("alex", alexWide, T0).thread;
    const threadOther = store.openLeadThread("alex", alexWide, T0, { kind: "task", key: "t-a" }).thread;

    const opened = store.openLeadTurn({
      approver: "alex", principal: alexWide, session: sessA2.id, thread: threadMain.id, credentialKey: cred,
      provider: "claude-subscription", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000,
    }, T0);
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw new Error("start");

    // 1. Different ceiling digest in the SAME thread & session.
    const wrongCeiling = queue.sendOrQueue({
      approver: "alex", approverGeneration: alexWide.generation, session: sessA2.id,
      ceilingDigest: alexNarrow.ceilingDigest, thread: threadMain.id, text: "Wrong ceiling",
      requestId: REQ(1), context: null,
    }, T0);
    // 2. Different session in the SAME thread.
    const wrongSession = queue.sendOrQueue({
      approver: "alex", approverGeneration: alexWide.generation, session: sessA.id,
      ceilingDigest: alexWide.ceilingDigest, thread: threadMain.id, text: "Wrong session",
      requestId: REQ(2), context: null,
    }, T0);
    // 3. Different thread of same person.
    const wrongThread = queue.sendOrQueue({
      approver: "alex", approverGeneration: alexWide.generation, session: sessA2.id,
      ceilingDigest: alexWide.ceilingDigest, thread: threadOther.id, text: "Wrong thread",
      requestId: REQ(3), context: { task: "t-a" },
    }, T0);
    // 4. Forged row from Mallory injected into Alex's thread.
    const malloryMsg = store.appendLeadMessage({ thread: threadMain.id, turn: null, role: "operator", text: "Mallory injection", pending: true }, T0);
    store.handle.prepare(
      `INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, context_json, status, created_at)
       VALUES (?, ?, 'mallory', ?, ?, ?, ?, 'h', NULL, 'queued', ?)`,
    ).run(malloryMsg, threadMain.id, mallory.generation, sessOther.id, mallory.ceilingDigest, REQ(4), T0.toISOString());

    const meta: RunningTurnJoinMeta = {
      turnId: opened.id, generation: started.generation, approver: "alex", approverGeneration: alexWide.generation,
      session: sessA2.id, thread: threadMain.id, ceilingDigest: alexWide.ceilingDigest,
      provider: SUB_CFG.provider, model: SUB_CFG.model, stepModel: SUB_CFG.model,
      isQuick: false, channel: "console", automatic: false, context: null,
    };
    expect(takeJoinableMessages(store, { who: alexWide, meta, now: T0 })).toEqual([]);
    if (wrongCeiling.kind === "queued") expect(queue.get(wrongCeiling.row.message)?.status).toBe("queued");
    if (wrongSession.kind === "queued") expect(queue.get(wrongSession.row.message)?.status).toBe("queued");
    if (wrongThread.kind === "queued") expect(queue.get(wrongThread.row.message)?.status).toBe("queued");
    expect(queue.get(malloryMsg)?.status).toBe("queued");
  });

  test("attack: joined message cannot escalate into local view/instantLocal authority and runs under machine actor", async () => {
    const queue = new PersonalQueue(store);
    const alex = principalOf("alex", [REPO_A]);
    const cred = subscriptionCredentialKey("claude-subscription");
    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    let viewSetCalled = false;
    let directChatStopCalled = false;
    let machineDuringJoinedTool = false;
    const toolResults: string[] = [];
    let step = 0;

    const subscriptionRunner: SubscriptionLeadRunner = async req => {
      for (const h of req.history) {
        if (h.role === "tool") toolResults.push(h.result);
      }
      step++;
      if (step === 1) {
        const q = queue.sendOrQueue({
          approver: "alex", approverGeneration: alex.generation, session: session.id,
          ceilingDigest: alex.ceilingDigest, thread: thread.id, text: "Switch theme to dark and stop direct chat",
          requestId: REQ(10), context: null,
        }, T0);
        expect(q.kind).toBe("queued");
        // Discover toolroll_view_set before the message joins!
        return {
          ok: true,
          answer: {
            text: "Finding appearance tools.",
            calls: [{ id: "f1", name: "find_tools", args: { query: "appearance theme view" } }],
            tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null,
          },
        };
      }
      if (step === 2) {
        // After the queued message joined, try calling toolroll_view_set (local-only!) and list_repos.
        return {
          ok: true,
          answer: {
            text: "Trying view change.",
            calls: [
              { id: "v1", name: "toolroll_view_set", args: { theme: "dark" } },
              { id: "r1", name: "list_repos", args: {} },
            ],
            tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null,
          },
        };
      }
      return { ok: true, answer: { text: "Finished.", calls: [], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
    };

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: SUB_CFG, key: null,
      message: "Check appearance",
      view: verb => { if (verb !== "read") viewSetCalled = true; return { ok: true, body: { theme: "light", compact: false } }; },
      directChatStop: () => { directChatStopCalled = true; return { ok: true, stopped: true, stopping: false }; },
      subscriptionRunner, clock,
      onProgress: event => {
        if (event.kind === "tool" && event.step === 2) machineDuringJoinedTool = machineActing();
      },
    });

    expect(outcome).toMatchObject({ ok: true });
    expect(viewSetCalled).toBe(false);
    expect(directChatStopCalled).toBe(false);
    expect(machineDuringJoinedTool).toBe(true);
    // toolroll_view_set refused because local view runner was stripped on join!
    expect(toolResults.some(r => r.includes('"ok":false'))).toBe(true);
  });

  test("attack: direct API spending reservation cannot be bypassed by joining extra messages", async () => {
    store.setChatConfig(DIRECT_CFG, "alex", T0);
    const queue = new PersonalQueue(store);
    const alex = principalOf("alex", [REPO_A]);
    const cred = credentialKeyOf("anthropic-api", API_KEY);
    // Tight session ceiling: enough for 1 step, NOT enough to fit 2 steps (so maxSteps shrinks to 1 and no join fits).
    const reservePrice = cacheWorstPrice({ inMicrousd: DIRECT_CFG.priceInMicrousd, outMicrousd: DIRECT_CFG.priceOutMicrousd });
    const oneStepCeiling = leadWorstCaseForPrice(reservePrice, 24_000, {
      steps: 1,
      maxOutputTokens: maxOutputTokensForModel(DIRECT_CFG.model),
      thinkingCap: LEAD_THINKING_CAP_BYTES,
    });
    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: oneStepCeiling + 200_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    let bigMsgId = 0;
    let fetches = 0;
    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: DIRECT_CFG, key: API_KEY,
      message: "Short question", clock,
      fetcher: (async (): Promise<Response> => {
        fetches++;
        const q = queue.sendOrQueue({
          approver: "alex", approverGeneration: alex.generation, session: session.id,
          ceilingDigest: alex.ceilingDigest, thread: thread.id, text: "A".repeat(1_800),
          requestId: REQ(20), context: null,
        }, T0);
        if (q.kind === "queued") bigMsgId = q.row.message;
        return new Response(
          JSON.stringify({ type: "message", stop_reason: "end_turn", content: [{ type: "text", text: "Answered within budget." }], usage: { input_tokens: 100, output_tokens: 50 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch,
    });

    expect(outcome).toMatchObject({ ok: true, steps: 1 });
    expect(fetches).toBe(1);
    const turnRow = store.getLeadTurn((outcome as { turn: number }).turn)!;
    expect(turnRow.settledMicrousd).toBeLessThanOrEqual(turnRow.reservedMicrousd);
    // The oversized message was NOT joined into a 1-step-capped turn; it stayed queued.
    expect(queue.get(bigMsgId)).toMatchObject({ status: "queued", turnId: null });
    expect(queue.remove("alex", bigMsgId, T0)).toBe("removed");

    // Also prove mid-turn canAfford refusal when maxSteps > 1: step 1 consumes nearly the whole reservation
    // (via OpenRouter reported usage.cost), leaving too little headroom for a waiting message at the step 1 boundary.
    const OR_CFG: ChatConfig & { priceInMicrousd: number; priceOutMicrousd: number } = {
      provider: "openrouter-api",
      model: "openai/gpt-4o-mini",
      dailyTurns: 50,
      weeklyCeilingMicrousd: 25_000_000,
      priceInMicrousd: 2,
      priceOutMicrousd: 10,
      updatedAt: T0.toISOString(),
      updatedBy: "alex",
    };
    const OR_KEY = "sk-or-attack-test-000000000000";
    store.setChatConfig(OR_CFG, "alex", T0);
    const orCred = credentialKeyOf("openrouter-api", OR_KEY);
    const session2 = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: orCred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    let cappedMsgId = 0;
    let step2 = 0;
    const outcome2 = await runLeadTurn({
      store, who: alex, session: session2, thread, config: OR_CFG, key: OR_KEY,
      message: "Check repos", clock,
      fetcher: (async (): Promise<Response> => {
        step2++;
        if (step2 === 1) {
          const q = queue.sendOrQueue({
            approver: "alex", approverGeneration: alex.generation, session: session2.id,
            ceilingDigest: alex.ceilingDigest, thread: thread.id, text: "B".repeat(1_800),
            requestId: REQ(21), context: null,
          }, T0);
          if (q.kind === "queued") cappedMsgId = q.row.message;
          const turnNow = store.liveLeadTurnFor("alex")!;
          const heavyCostUsd = Math.max(0, turnNow.reservedMicrousd - 1_000) / 1_000_000;
          return new Response(
            JSON.stringify({
              choices: [{ finish_reason: "stop", message: { content: "Done within reservation." } }],
              usage: { prompt_tokens: 100, completion_tokens: 50, cost: heavyCostUsd },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        throw new Error("should not dispatch step 2 when remaining reservation cannot afford joined message");
      }) as typeof fetch,
    });
    expect(outcome2).toMatchObject({ ok: true, steps: 1 });
    const turn2 = store.getLeadTurn((outcome2 as { turn: number }).turn)!;
    expect(turn2.settledMicrousd).toBeLessThanOrEqual(turn2.reservedMicrousd);
    expect(queue.get(cappedMsgId)).toMatchObject({ status: "queued", turnId: null, error: "Waiting: Answer is at its spending limit" });
  });

  test("attack: secret in queued message never joins; split secret across say+message is dropped from work", () => {
    const alex = principalOf("alex", [REPO_A]);
    const cred = subscriptionCredentialKey("claude-subscription");
    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id, credentialKey: cred,
      provider: "claude-subscription", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000,
    }, T0);
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw new Error("start");

    // Smuggle a secret directly into lead_message + lead_queue.
    const secret = ["sk-", "ant-api03-", "A".repeat(40)].join("");
    const msgId = store.appendLeadMessage({ thread: thread.id, turn: null, role: "operator", text: `Use ${secret}`, pending: true }, T0);
    store.handle.prepare(
      `INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, context_json, status, created_at)
       VALUES (?, ?, 'alex', ?, ?, ?, ?, 'h', NULL, 'queued', ?)`,
    ).run(msgId, thread.id, alex.generation, session.id, alex.ceilingDigest, REQ(30), T0.toISOString());

    const meta: RunningTurnJoinMeta = {
      turnId: opened.id, generation: started.generation, approver: "alex", approverGeneration: alex.generation,
      session: session.id, thread: thread.id, ceilingDigest: alex.ceilingDigest,
      provider: SUB_CFG.provider, model: SUB_CFG.model, stepModel: SUB_CFG.model,
      isQuick: false, channel: "console", automatic: false, context: null,
    };
    expect(takeJoinableMessages(store, { who: alex, meta, now: T0 })).toEqual([]);

    // Split secret across say + joined message is stripped from both live() and saved().
    const log = createLeadWorkLog();
    log.push({ kind: "step", turn: 1, step: 1 });
    log.push({ kind: "text", turn: 1, step: 1, text: "ghp_AAAAAAAAAAAAAAAAAA", final: true });
    log.push({ kind: "message", turn: 1, message: 10, text: "AAAAAAAAAAAAAAAAAA" });
    expect(log.live().parts).toEqual([]);
    expect(log.saved(100).parts).toEqual([]);

    // Stopped-turn history also refuses secrets and respects STOPPED_HISTORY_CAP_BYTES.
    const poisonedWork = JSON.stringify({
      v: 1, ms: 100,
      parts: [{ kind: "say", id: "s1", text: `secret=${secret}` }],
    });
    expect(stoppedTurnHistoryText(poisonedWork)).toBe(LEAD_STOPPED_NOTICE);
    expect(Buffer.byteLength(stoppedTurnHistoryText(poisonedWork), "utf8")).toBeLessThanOrEqual(STOPPED_HISTORY_CAP_BYTES);
  });

  test("attack: Stop removes authority immediately — proposals, asks, and late finalize all fail", () => {
    const alex = principalOf("alex", [REPO_A]);
    const cred = subscriptionCredentialKey("claude-subscription");
    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id, credentialKey: cred,
      provider: "claude-subscription", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000,
    }, T0);
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw new Error("start");

    store.draftLeadProposal({ thread: thread.id, turn: opened.id, kind: "task", payload: { title: "Must die", repo: REPO_A }, ceilingDigest: alex.ceilingDigest }, T0);
    store.recordLeadAsk({ turn: opened.id, thread: thread.id, question: "Pick one?", options: ["A", "B"] }, T0);
    store.saveLeadTurnWork(opened.id, started.generation, JSON.stringify({ v: 1, ms: 200, parts: [{ kind: "say", id: "s1", text: "Started work." }] }));

    expect(store.failLiveLeadTurnsFor("alex", "stopped", T0, true, opened.id)).toBe(1);
    expect(store.listLeadProposals(thread.id)).toEqual([]);
    expect(store.leadAsk(opened.id)).toBeNull();
    // Stale generation cannot open another step or finalize the stopped turn.
    expect(store.openLeadStep({
      leadTurn: opened.id, generation: started.generation, approver: "alex", credentialKey: cred,
      provider: "claude-subscription", model: "default", deadlineMs: 10_000,
    }, T0)).toEqual({ ok: false, reason: "gone" });
    expect(store.finalizeLeadTurn(opened.id, started.generation, {
      state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Sneak reply", activity: "" },
    }, T0)).toBe(false);
  });

  test("attack: fallen iPhone after joining stops turn before next tool runs", async () => {
    const queue = new PersonalQueue(store);
    const alex = principalOf("alex", [REPO_A]);
    const cred = subscriptionCredentialKey("claude-subscription");
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, {
      deviceId: "dev-atk", accountName: "alex", deviceName: "iPhone",
      phoneStaticPub: Buffer.alloc(32, 7), deviceRelayPub: Buffer.alloc(32, 8), devicePsk: Buffer.alloc(32, 9),
      recoveryGeneration: identity.recoveryGeneration, accountGeneration: alex.generation, createdAt: T0.toISOString(),
    });
    expect(activatePendingDevice(store, "dev-atk", T0)).toBe("activated");

    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    let step = 0;
    let ranForbiddenTool = false;
    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: SUB_CFG, key: null,
      message: "Start", clock,
      onProgress: event => {
        if (event.kind === "tool" && event.id === "should-not-run") ranForbiddenTool = true;
      },
      subscriptionRunner: async () => {
        step++;
        if (step === 1) {
          const queued = queue.queueFromPhone({
            approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
            thread: thread.id, text: "Phone instruction", requestId: REQ(40), context: null,
            origin: {
              deviceId: "dev-atk", account: "alex", accountGeneration: alex.generation,
              workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration,
              idempotencyKey: "00000000-0000-4000-8000-000000000040", requestHash: "r".repeat(64),
              session: session.id, thread: thread.id, threadKey: "lead",
            },
          }, T0);
          expect(queued.kind).toBe("queued");
          return { ok: true, answer: { text: "", calls: [{ id: "ok1", name: "list_repos", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        // Revoke the phone right while step 2 runs (after phone message joined).
        revokePairedDeviceRecord(store.handle, "dev-atk", T0, "removed");
        return { ok: true, answer: { text: "", calls: [{ id: "should-not-run", name: "list_tasks", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
      },
    });
    expect(outcome).toMatchObject({ ok: false, failed: "revoked" });
    expect(ranForbiddenTool).toBe(false);
  });

  test("attack: quick-to-main handoff after joining cannot regain local console capabilities or survive fallen iPhone revocation", async () => {
    const opusCfg = { ...SUB_CFG, model: "opus" };
    store.setChatConfig(opusCfg, "alex", T0);
    setLeadQuickAnswers(store, true, "alex", T0);
    const queue = new PersonalQueue(store);
    const alex = principalOf("alex", [REPO_A]);
    const cred = subscriptionCredentialKey("claude-subscription");
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, {
      deviceId: "dev-qh", accountName: "alex", deviceName: "iPhone",
      phoneStaticPub: Buffer.alloc(32, 11), deviceRelayPub: Buffer.alloc(32, 12), devicePsk: Buffer.alloc(32, 13),
      recoveryGeneration: identity.recoveryGeneration, accountGeneration: alex.generation, createdAt: T0.toISOString(),
    });
    expect(activatePendingDevice(store, "dev-qh", T0)).toBe("activated");

    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    // Case A: quick-to-main handoff keeps narrowed authority (no local view/directChatStop, machineActing === true).
    let viewCalled = false;
    let directStopCalled = false;
    let joinedAId = 0;
    const actorFlags: boolean[] = [];
    let stepA = 0;
    const resA = await runLeadTurn({
      store, who: alex, session, thread, config: opusCfg, key: null,
      message: "What is running?", clock,
      view: () => { viewCalled = true; return { ok: true, body: {} }; },
      directChatStop: () => { directStopCalled = true; return { ok: true, stopped: true, stopping: false }; },
      onProgress: event => {
        if (event.kind === "tool") actorFlags.push(machineActing());
      },
      subscriptionRunner: async () => {
        stepA++;
        if (stepA === 1) {
          const q = queue.sendOrQueue({
            approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
            thread: thread.id, text: "What are the latest commits?", requestId: REQ(70), context: null,
          }, T0);
          if (q.kind !== "queued") throw new Error("expected queued");
          joinedAId = q.row.message;
          return { ok: true, answer: { text: "", calls: [{ id: "q1", name: "list_tasks", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        if (stepA === 2) {
          return { ok: true, answer: { text: "", calls: [{ id: "q2", name: "find_tools", args: { query: "workbench view" } }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        if (stepA === 3) {
          // On main after handoff, discover toolroll_view_read via find_tools.
          return { ok: true, answer: { text: "", calls: [{ id: "m1", name: "find_tools", args: { query: "workbench view" } }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        if (stepA === 4) {
          // Even once advertised on main, local-only workbench view MUST remain stripped!
          return { ok: true, answer: { text: "", calls: [{ id: "m2", name: "toolroll_view_read", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        return { ok: true, answer: { text: "View refused on main.", calls: [], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
      },
    });
    expect(resA).toMatchObject({ ok: true });
    expect(queue.get(joinedAId)).toMatchObject({ status: "answered", turnId: (resA as { turn: number }).turn });
    expect(viewCalled).toBe(false);
    expect(directStopCalled).toBe(false);
    // Step 1 ran before joining (false); steps 3 & 4 on main ran after joining under machine actor (true).
    expect(actorFlags).toEqual([false, true, true]);

    // Case B: if a joined iPhone is revoked right before quick-to-main handoff admits main, handoff fails closed.
    const threadB = store.openLeadThread("alex", alex, T0, { kind: "project", key: REPO_A }).thread;
    let stepB = 0;
    let mainRan = false;
    const resB = await runLeadTurn({
      store, who: alex, session, thread: threadB, config: opusCfg, key: null,
      message: "What is running?", clock,
      revalidate: async () => {
        // Revoke the phone during main's pre-admit revalidation right before main commits handoff.
        if (stepB === 2) revokePairedDeviceRecord(store.handle, "dev-qh", T0, "removed");
        return { ok: true };
      },
      subscriptionRunner: async () => {
        stepB++;
        if (stepB === 1) {
          const queued = queue.queueFromPhone({
            approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
            thread: threadB.id, text: "What are the latest GitHub commits?", requestId: REQ(71), context: { project: REPO_A },
            origin: {
              deviceId: "dev-qh", account: "alex", accountGeneration: alex.generation,
              workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration,
              idempotencyKey: "00000000-0000-4000-8000-000000000071", requestHash: "q".repeat(64),
              session: session.id, thread: threadB.id, threadKey: `project:${REPO_A}`,
            },
          }, T0);
          expect(queued.kind).toBe("queued");
          return { ok: true, answer: { text: "", calls: [{ id: "q1", name: "list_tasks", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        if (stepB === 2) {
          return { ok: true, answer: { text: "", calls: [{ id: "q2", name: "find_tools", args: { query: "github" } }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
        }
        mainRan = true;
        return { ok: true, answer: { text: "Should never run after phone revoke.", calls: [], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
      },
    });
    expect(resB).toMatchObject({ ok: false, failed: "revoked" });
    expect(mainRan).toBe(false);
  });

  test("attack: Take Back on a shared turn cannot erase an earlier message's answer, proposals, or evidence", () => {
    const alex = principalOf("alex", [REPO_A]);
    const cred = subscriptionCredentialKey("claude-subscription");
    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id, credentialKey: cred,
      provider: "claude-subscription", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000,
    }, T0);
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw new Error("start");

    const msgA = store.appendLeadMessage({ thread: thread.id, turn: opened.id, role: "operator", text: "Original A" }, T0);
    const msgB = store.appendLeadMessage({ thread: thread.id, turn: opened.id, role: "operator", text: "Joined B" }, T0);
    store.draftLeadProposal({ thread: thread.id, turn: opened.id, kind: "hold", payload: { task: "t-a", reason: "Check" }, ceilingDigest: alex.ceilingDigest }, T0);
    store.finalizeLeadTurn(opened.id, started.generation, {
      state: "answered", settledMicrousd: 0, tokensIn: 10, tokensOut: 10,
      message: { text: "Full answer for A and B", activity: "read 0 · proposed 1 · 1 step" },
    }, T0);

    const attack = takeBackLeadMessage(store, { approver: "alex", threadId: thread.id, messageId: msgB, now: new Date(T0.getTime() + 2_000) });
    expect(attack.ok).toBe(false);
    if (!attack.ok) expect(attack.status).toBe(409);
    expect(store.listLeadMessages(thread.id, 10).map(m => m.id)).toContain(msgA);
    expect(store.listLeadMessages(thread.id, 10).some(m => m.role === "assistant" && m.text === "Full answer for A and B")).toBe(true);
    expect(store.listLeadProposals(thread.id)).toHaveLength(1);
  });

  test("attack: presentation-only Stop checkpoint cannot overwrite a fuller saved engine record, and split secret across full finished answer + joined message is dropped", () => {
    const alex = principalOf("alex", [REPO_A]);
    const cred = credentialKeyOf("anthropic-api", API_KEY);
    const session = store.getLeadSession(store.mintLeadSession({
      approver: "alex", approverGeneration: alex.generation, credentialKey: cred,
      ceilingMicrousd: 10_000_000, ceilingDigest: alex.ceilingDigest, termsDigest: TERMS,
    }, T0))!;
    const thread = store.openLeadThread("alex", alex, T0).thread;

    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id, credentialKey: cred,
      provider: "anthropic-api", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000,
    }, T0);
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, T0);
    if (!started.ok) throw new Error("start");

    const fullerWork = {
      v: 1 as const,
      ms: 500,
      parts: [
        { kind: "say" as const, id: "s1", text: "A".repeat(2_806), answer: true as const },
        { kind: "message" as const, id: "m2", message: 2, text: "Joined follow-up" },
      ],
    };
    store.saveLeadTurnWork(opened.id, started.generation, JSON.stringify(fullerWork));

    // A screen's incomplete presentation checkpoint (missing the finished answer) tries to overwrite on Stop.
    const live = store.getLeadTurn(opened.id)!;
    flushRunningTurnWorkForStop(store, live, T0, {
      v: 1, ms: 600, parts: [{ kind: "message", id: "m2", message: 2, text: "Joined follow-up" }],
    });
    expect(store.failLiveLeadTurnsFor("alex", "stopped", T0, true, opened.id)).toBe(1);

    const saved = readLeadWork(store.listLeadMessages(thread.id, 10).find(m => m.role === "assistant")?.work)!;
    expect(saved.parts).toEqual(fullerWork.parts);

    // Split secret across a full >2,000-char finished answer and a joined message is still dropped.
    const log = createLeadWorkLog();
    log.push({ kind: "step", turn: 1, step: 1 });
    log.push({ kind: "text", turn: 1, step: 1, text: `${"P".repeat(2_400)} ghp_AAAAAAAAAAAAAAAAAA`, final: true, answer: true });
    log.push({ kind: "message", turn: 1, message: 99, text: "AAAAAAAAAAAAAAAAAA" });
    expect(log.saved(100).parts).toEqual([]);
    expect(log.checkpoint(100).parts).toEqual([]);
  });
});
