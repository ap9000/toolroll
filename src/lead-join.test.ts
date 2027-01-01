import { asTokenRequest } from "./remote-run.js";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createCompanionChat } from "./companion/chat.js";
import { activatePendingDevice, loadOrCreateCompanionHostKeys, revokePairedDeviceRecord, savePendingDevice } from "./companion/store.js";
import type { PairedDevicePrincipal } from "./companion/daemon.js";
import { credentialKeyOf, subscriptionCredentialKey } from "./converse.js";
import { leadChatOf } from "./engine-chat.js";
import {
  LEAD_FAILURE_COPY,
  leadFailureText,
  historyFor,
  runLeadTurn,
} from "./lead.js";
import {
  STOPPED_HISTORY_CAP_BYTES,
  WILL_BE_READ_NEXT, waitingDetailForRow,
  cancelFallenJoinedPhoneWork,
  stoppedTurnHistoryText,
  takeJoinableMessages, unregisterRunningLeadTurn,
  type RunningTurnJoinMeta,
} from "./lead-join.js";
import { readTimeline } from "./chat-v2/timeline.js";
import { threadWindowExtras } from "./server/chat-thread.js";
import { recordThreadOpening } from "./thread-opening.js";
import { displayLeadMessages, proposalsFor } from "./lead-display.js";
import type { LeadProgress } from "./lead-progress.js";
import { PersonalQueue, type LeadQueueContext } from "./lead-queue.js";
import { createPersonalQueueRuntime } from "./lead-queue-runtime.js";
import { createLeadWorkLog, readLeadWork } from "./lead-work.js";
import { createLiveReply } from "./live-reply.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { fileTaskProposal } from "./proposal.js";
import { addApprover, machineActing } from "./scope.js";
import type { ChatEnablement, LiveTurn } from "./server/chat-projection.js";
import { chatSnapshot } from "./server/live.js";
import {
  LEAD_STOPPED_NOTICE, LEAD_FOLLOW_MESSAGE,
  openStore,
  type ChatConfig,
  type LeadSession,
  type LeadThread,
  type Store,
} from "./store.js";
import { astra, leadModels } from "../test/lead-effort.js";
import { createSubscriptionLeadSession, performSubscriptionLeadRequest, type SubscriptionLeadRunner } from "./subscription-chat.js";

const T0 = new Date("2026-12-20T10:00:00.000Z");
const REPO = "/repo/alpha";
const OTHER_REPO = "/repo/beta";
const API_KEY = "sk-ant-test-key-0000000000000000";
const OR_KEY = "sk-or-test-key-0000000000000000";
const TERMS = "a".repeat(64);
const REQUEST_ID = (n: number) => n.toString(16).padStart(32, "0");

/** A config as it is saved: its prices are always known. */
type SavedConfig = ChatConfig & { priceInMicrousd: number; priceOutMicrousd: number };
const ANTHROPIC_CONFIG: SavedConfig = {
  provider: "anthropic-api",
  model: "claude-sonnet-4-6",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 25_000_000,
  priceInMicrousd: 2,
  priceOutMicrousd: 10,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
};

const OPENROUTER_CONFIG: SavedConfig = {
  provider: "openrouter-api",
  model: "openai/gpt-4o-mini",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 25_000_000,
  priceInMicrousd: 1,
  priceOutMicrousd: 2,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
};

const SUB_CONFIG = (provider: "claude-subscription" | "codex-subscription" | "gemini-subscription"): SavedConfig => ({
  provider,
  model: "default",
  dailyTurns: 50,
  weeklyCeilingMicrousd: 0,
  priceInMicrousd: 0,
  priceOutMicrousd: 0,
  updatedAt: T0.toISOString(),
  updatedBy: "alex",
});

function anthropicToolReply(id: string, name: string, input: Record<string, unknown>, text = ""): Response {
  const content: unknown[] = [];
  if (text !== "") content.push({ type: "text", text });
  content.push({ type: "tool_use", id, name, input });
  return new Response(
    JSON.stringify({ type: "message", stop_reason: "tool_use", content, usage: { input_tokens: 40, output_tokens: 20 } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function anthropicTextReply(text: string): Response {
  return new Response(
    JSON.stringify({ type: "message", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 40, output_tokens: 20 } }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function openRouterToolReply(id: string, name: string, args: Record<string, unknown>, text = ""): Response {
  return new Response(
    JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: text === "" ? null : text,
          tool_calls: [{ id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
      }],
      usage: { prompt_tokens: 40, completion_tokens: 20 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function openRouterTextReply(text: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: text } }],
      usage: { prompt_tokens: 40, completion_tokens: 20 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("joining waiting messages and Stop keeping work", () => {
  let store: Store;
  let clockMs: number;
  const clock = () => new Date(clockMs);
  let alex: VerifiedApprover;
  let bob: VerifiedApprover;

  const principalOf = (name: string, repos: readonly string[] = [REPO, OTHER_REPO]): VerifiedApprover => {
    const row = store.accountOf(name);
    if (row === null) throw new Error(`missing account ${name}`);
    const proved = verifyApproverStanding(store, name, row.generation, repos, "personal");
    if (!proved.ok) throw new Error(`standing failed for ${name}`);
    return proved.who;
  };

  const openSession = (who: VerifiedApprover, config: ChatConfig, key: string | null): LeadSession => {
    const credentialKey = key !== null && (config.provider === "anthropic-api" || config.provider === "openrouter-api")
      ? credentialKeyOf(config.provider, key)
      : subscriptionCredentialKey(config.provider as "claude-subscription" | "codex-subscription" | "gemini-subscription");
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

  const openThread = (who: VerifiedApprover, scope?: Parameters<Store["openLeadThread"]>[3]): LeadThread =>
    store.openLeadThread(who.name, who, clock(), scope).thread;

  const enqueue = (
    queue: PersonalQueue,
    who: VerifiedApprover,
    session: LeadSession,
    thread: LeadThread,
    text: string,
    reqNum: number,
    context: LeadQueueContext | null = null,
  ) => {
    const res = queue.sendOrQueue({
      approver: who.name,
      approverGeneration: who.generation,
      session: session.id,
      ceilingDigest: who.ceilingDigest,
      thread: thread.id,
      text,
      requestId: REQUEST_ID(reqNum),
      context,
    }, clock());
    if (res.kind !== "queued") throw new Error(`expected queued, got ${res.kind}`);
    return res.row;
  };

  beforeEach(() => {
    store = openStore(":memory:");
    clockMs = T0.getTime();
    const alexAdded = addApprover(store, "alex", T0);
    if (!alexAdded.ok) throw new Error("add alex");
    expect(addApprover(store, "bob", T0, { name: "alex", token: alexAdded.token }).ok).toBe(true);
    store.setChatConfig(ANTHROPIC_CONFIG, "alex", T0);
    expect(fileTaskProposal(store, { id: "t-1", title: "Alpha task", repo: REPO, filedVia: "cli" }, T0).ok).toBe(true);
    expect(fileTaskProposal(store, { id: "t-2", title: "Beta task", repo: OTHER_REPO, filedVia: "cli" }, T0).ok).toBe(true);
    alex = principalOf("alex");
    bob = principalOf("bob");
  });

  afterEach(() => {
    store.close();
  });

  test("joins at tool-result step boundary on direct Anthropic API and places message between prior and later work", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    const thread = openThread(alex);
    const bodies: string[] = [];
    const liveWorkSnapshots: ReturnType<ReturnType<typeof createLeadWorkLog>["live"]>[] = [];
    const workLog = createLeadWorkLog({ asked: "Check projects" });
    let joinedId = 0;

    let stepCall = 0;
    const fetcher = (async (_url: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(String(init?.body ?? ""));
      stepCall++;
      if (stepCall === 1) {
        const queued = enqueue(queue, alex, session, thread, "Also list tasks please", 1);
        joinedId = queued.message;
        expect(queued.error).toBe(`Waiting: ${WILL_BE_READ_NEXT}`);
        return anthropicToolReply("c1", "list_repos", {}, "Listing projects first.");
      }
      if (stepCall === 2) {
        return anthropicToolReply("c2", "list_tasks", {}, "Now checking tasks.");
      }
      return anthropicTextReply("Checked projects and tasks.");
    }) as typeof fetch;

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CONFIG, key: API_KEY,
      message: "Check projects", fetcher, clock,
      onProgress: event => {
        workLog.push(event);
        if (event.kind === "message") liveWorkSnapshots.push(workLog.live());
      },
    });

    expect(outcome).toMatchObject({ ok: true, reply: "Checked projects and tasks.", steps: 3 });
    // Joined text reached the model on step 2 in the Anthropic wire body.
    expect(bodies[0]).not.toContain("Also list tasks please");
    expect(bodies[1]).toContain("Also list tasks please");
    // Queue row settled as answered, lead_message bound to the turn and no longer pending.
    expect(queue.get(joinedId)).toMatchObject({ status: "answered", error: null, turnId: (outcome as { turn: number }).turn });
    expect(store.handle.prepare("SELECT pending, turn FROM lead_message WHERE id = ?").get(joinedId)).toEqual({
      pending: 0, turn: (outcome as { turn: number }).turn,
    });
    // Live work right when the message joined already placed prior work above and the message right after it.
    // (Direct API keeps step narration in saved work rather than streaming text to watchers.)
    expect(liveWorkSnapshots).toHaveLength(1);
    expect(liveWorkSnapshots[0]!.parts.map(p => p.kind)).toEqual(["work", "message"]);
    expect(liveWorkSnapshots[0]!.parts[1]).toEqual({ kind: "message", id: `m${joinedId}`, message: joinedId, text: "Also list tasks please" });
    // Saved work has prior work above the joined message and later work below it.
    const assistantRow = store.listLeadMessages(thread.id, 10).at(-1)!;
    const saved = readLeadWork(assistantRow.work)!;
    expect(saved.parts.map(p => p.kind)).toEqual(["say", "work", "message", "say", "work"]);
    expect(saved.parts[2]).toEqual({ kind: "message", id: `m${joinedId}`, message: joinedId, text: "Also list tasks please" });
  });

  test("joins at tool-result step boundary on direct OpenRouter API", async () => {
    store.setChatConfig(OPENROUTER_CONFIG, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, OPENROUTER_CONFIG, OR_KEY);
    const thread = openThread(alex);
    const bodies: string[] = [];
    let stepCall = 0;

    const fetcher = (async (_url: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(String(init?.body ?? ""));
      stepCall++;
      if (stepCall === 1) {
        enqueue(queue, alex, session, thread, "Include open count", 2);
        return openRouterToolReply("or1", "list_repos", {}, "Listing.");
      }
      return openRouterTextReply("2 projects, 2 open tasks.");
    }) as typeof fetch;

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: OPENROUTER_CONFIG, key: OR_KEY,
      message: "Check status", fetcher, clock,
    });
    expect(outcome).toMatchObject({ ok: true, reply: "2 projects, 2 open tasks.", steps: 2 });
    const parsedStep2 = JSON.parse(bodies[1]!) as { messages: { role: string; content: unknown }[] };
    expect(parsedStep2.messages.some(m => m.role === "user" && String(m.content).includes("Include open count"))).toBe(true);
  });

  test("joins at step boundary on per-step subscription path", async () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);
    const histories: unknown[][] = [];

    const subscriptionRunner: SubscriptionLeadRunner = async req => {
      histories.push([...req.history]);
      if (histories.length === 1) {
        enqueue(queue, alex, session, thread, "Check beta too", 3);
        asTokenRequest(() => enqueue(queue, alex, session, thread, "Check gamma", 4), "alex");
        return { ok: true, answer: { text: "Checking alpha.", calls: [{ id: "s1", name: "list_repos", args: {} }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
      }
      return { ok: true, answer: { text: "Checked alpha and beta.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
    };

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null,
      message: "Check alpha", subscriptionRunner, clock,
    });
    expect(outcome).toMatchObject({ ok: true, reply: "Checked alpha and beta.", steps: 2 });
    expect(histories[1]).toEqual(expect.arrayContaining([{ role: "operator", text: "Check beta too" }, { role: "operator", text: "From program for alex:\n| Check gamma" }]));
    const rows = store.listLeadHistory(thread.id, 40);
    const last = rows.at(-1)!;
    const joined = rows.find(row => row.text === "Check gamma")!;
    // Place the final work record beyond the history window without changing its joined message ids.
    for (let i = 0; i < 41; i++) store.appendLeadMessage({ thread: thread.id, turn: last.turn, role: "operator", text: "More context" }, T0);
    store.appendLeadMessage({ thread: thread.id, turn: last.turn, role: "assistant", text: last.text, work: last.work ?? null }, T0);
    expect(store.listLeadHistory(thread.id, 40).some(row => row.id === joined.id)).toBe(false);
    const gamma = () => historyFor(store, thread.id).filter(row => row.role === "operator").map(row => row.text).filter(text => text.includes("Check gamma"));
    expect.soft(gamma()).toEqual(["From program for alex:\n| Check gamma"]);
    store.handle.prepare("UPDATE lead_message SET turn=NULL, pending=1 WHERE id=?").run(joined.id);
    expect.soft(gamma()).toEqual(["From a program:\n| Check gamma"]);
  });

  test("joins on warm Claude stream-json session and delivers joined text in the stdin follow-up frame", async () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);

    const dir = mkdtempSync(join(tmpdir(), "so-join-claude-"));
    try {
      const logFile = join(dir, "frames.jsonl");
      const mockScript = join(dir, "mock-claude.mjs");
      writeFileSync(
        mockScript,
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
let step = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  step++;
  const text = Array.isArray(frame.message?.content) ? frame.message.content.map(c => c.text ?? "").join("") : String(frame.message?.content ?? "");
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ step, text }) + "\\n");
  if (step === 1) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "Reading repos.", calls: [{ id: "c1", name: "list_repos", argumentsJson: "{}" }] }, usage: { input_tokens: 100, output_tokens: 20 } }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "Warm Claude read your joined note.", calls: [] }, usage: { input_tokens: 120, output_tokens: 20 } }) + "\\n");
  }
}
`,
      );
      const outcome = await runLeadTurn({
        store, who: alex, session, thread, config: cfg, key: null,
        message: "Start check", clock,
        onProgress: event => {
          if (event.kind === "tool-result") enqueue(queue, alex, session, thread, "Warm Claude steer text", 4);
        },
        subscriptionSessionFactory: init => createSubscriptionLeadSession(init, {
          spawnChild: ((_cmd: string, _args: readonly string[], opts: Parameters<typeof spawn>[2]) => spawn(process.execPath, [mockScript], opts)) as typeof spawn,
        }),
      });
      expect(outcome).toMatchObject({ ok: true, reply: "Warm Claude read your joined note.", steps: 2 });
      const frames = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as { step: number; text: string });
      expect(frames).toHaveLength(2);
      expect(frames[1]!.text).toContain("OPERATOR MESSAGE (sent while you were working):\nWarm Claude steer text");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([false, true])("delivers joined text on warm Codex, with effort withdrawn before resume: %s", async withdrawn => {
    const cfg = { ...SUB_CONFIG("codex-subscription"), model: astra, effort: "persistent" as const };
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);

    const root = mkdtempSync(join(tmpdir(), "so-join-codex-"));
    const sourceHome = join(root, ".codex");
    try {
      leadModels(root);
      writeFileSync(join(sourceHome, "auth.json"), JSON.stringify({ token: "test" }));
      mkdirSync(join(sourceHome, "sessions"), { recursive: true });
      const stdins: string[] = [];
      const argsSeen: (readonly string[])[] = [];

      const runner: NonNullable<Parameters<typeof performSubscriptionLeadRequest>[1]> = async (_file, args, options) => {
        argsSeen.push(args);
        stdins.push(options?.stdin ?? "");
        if (stdins.length === 1) {
          enqueue(queue, alex, session, thread, "Warm Codex steer text", 5);
          return {
            code: 0, stderr: "", timedOut: false, notFound: false,
            stdout: [
              JSON.stringify({ type: "thread.started", thread_id: "thr_join_1" }),
              JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ text: "Checking.", calls: [{ id: "cx1", name: "list_repos", argumentsJson: "{}" }] }) } }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 100, output_tokens: 10 } }),
            ].join("\n"),
          };
        }
        return {
          code: 0, stderr: "", timedOut: false, notFound: false,
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "thr_join_1" }),
            JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ text: "Warm Codex read your joined note.", calls: [] }) } }),
            JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, output_tokens: 10 } }),
          ].join("\n"),
        };
      };

      const outcome = await runLeadTurn({
        store, who: alex, session, thread, config: cfg, key: null,
        message: "Start codex check", clock, codexHome: sourceHome,
        onProgress: event => {
          if (withdrawn && event.kind === "step" && event.step === 2) leadModels(root, false);
        },
        subscriptionRunner: request => performSubscriptionLeadRequest(request, runner),
        subscriptionSessionFactory: init => createSubscriptionLeadSession(init, { codexHomeSource: () => sourceHome, runner }),
      });
      expect(outcome).toMatchObject({ ok: true, reply: "Warm Codex read your joined note.", steps: 2 });
      expect(argsSeen).toHaveLength(2);
      expect(argsSeen[0]).toContain('model_reasoning_effort="persistent"');
      if (withdrawn) {
        expect(argsSeen[1]).toContain("--ephemeral");
        expect(argsSeen[1]!.some(arg => arg.startsWith("model_reasoning_effort="))).toBe(false);
        expect(stdins[1]).toContain("Warm Codex steer text");
      } else {
        expect(argsSeen[1]!.slice(0, 3)).toEqual(["exec", "resume", "thr_join_1"]);
        expect(stdins[1]).toContain("OPERATOR MESSAGE (sent while you were working):\nWarm Codex steer text");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("joins on warm Gemini agy-conversation session and delivers joined text on no-tool-calls boundary too", async () => {
    const cfg = SUB_CONFIG("gemini-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);
    const prompts: string[] = [];

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null,
      message: "Quick question", clock,
      subscriptionSessionFactory: init => createSubscriptionLeadSession(init, {
        locate: bin => (bin === "agy" ? "/opt/agy" : null),
        probeHelp: () => "agy -p <prompt> --conversation <id>",
        runner: async (_file, args) => {
          const pIdx = args.indexOf("-p");
          prompts.push(pIdx >= 0 ? args[pIdx + 1]! : "");
          if (prompts.length === 1) {
            // Arrives as the last words are written (step 1 has NO tool calls!).
            enqueue(queue, alex, session, thread, "Wait, add one more detail", 6);
            return {
              code: 0, stderr: "", timedOut: false, notFound: false,
              stdout: JSON.stringify({ event: "result", conversation_id: "conv_join_1", result: { response: JSON.stringify({ text: "First answer complete.", calls: [] }) } }),
            };
          }
          return {
            code: 0, stderr: "", timedOut: false, notFound: false,
            stdout: JSON.stringify({ event: "result", conversation_id: "conv_join_1", result: { response: JSON.stringify({ text: "Added that detail too.", calls: [] }) } }),
          };
        },
      }),
    });

    expect(outcome).toMatchObject({ ok: true, reply: "Added that detail too.", steps: 2 });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("OPERATOR MESSAGE (sent while you were working):\nWait, add one more detail");
    // Step 1's words stand right above the joined message in saved work.
    const assistant = store.listLeadMessages(thread.id, 10).at(-1)!;
    const saved = readLeadWork(assistant.work)!;
    expect(saved.parts).toMatchObject([
      { kind: "say", text: "First answer complete." },
      { kind: "message", text: "Wait, add one more detail" },
    ]);
  });

  test("two messages join in order (including onto a queued opening turn without UNIQUE conflict)", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    const thread = openThread(alex);
    // Start a busy turn, queue opening message M0, then end busy turn and claim M0 so M0 holds status='running'.
    const opener = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id,
      credentialKey: credentialKeyOf("anthropic-api", API_KEY), provider: "anthropic-api",
      reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000,
    }, clock());
    if (!opener.ok) throw new Error("busy failed");
    const openerStarted = store.startLeadTurn(opener.id, clock());
    if (!openerStarted.ok) throw new Error("start failed");
    const m0 = enqueue(queue, alex, session, thread, "Opening queued message", 10);
    store.finalizeLeadTurn(opener.id, openerStarted.generation, { state: "answered", settledMicrousd: 0, tokensIn: 0, tokensOut: 0, message: { text: "Prior done.", activity: "" } }, clock());

    const claim = queue.claimNext("personal:test", clock())!;
    expect(claim.message).toBe(m0.message);

    let m1Id = 0, m2Id = 0;
    const bodies: string[] = [];
    let calls = 0;
    const fetcher = (async (_url: unknown, init?: RequestInit): Promise<Response> => {
      bodies.push(String(init?.body ?? ""));
      calls++;
      if (calls === 1) {
        m1Id = enqueue(queue, alex, session, thread, "First follow-up", 11).message;
        m2Id = enqueue(queue, alex, session, thread, "Second follow-up", 12).message;
        return anthropicToolReply("c1", "list_repos", {});
      }
      return anthropicTextReply("Handled opening plus both follow-ups.");
    }) as typeof fetch;

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CONFIG, key: API_KEY,
      message: claim.text, requestId: claim.requestId, queuedMessageId: claim.message,
      queueClaim: { message: claim.message, runner: claim.runner, generation: claim.generation },
      onAdmitted: id => { if (!queue.bindTurn(claim, id)) throw new Error("bind failed"); },
      fetcher, clock,
    });
    expect(outcome).toMatchObject({ ok: true, reply: "Handled opening plus both follow-ups.", steps: 2 });
    const body2 = bodies[1]!;
    expect(body2.indexOf("First follow-up")).toBeGreaterThan(-1);
    expect(body2.indexOf("Second follow-up")).toBeGreaterThan(body2.indexOf("First follow-up"));
    expect(queue.get(m1Id)).toMatchObject({ status: "answered" });
    expect(queue.get(m2Id)).toMatchObject({ status: "answered" });
    const saved = readLeadWork(store.listLeadMessages(thread.id, 10).at(-1)!.work)!;
    expect(saved.parts.filter(p => p.kind === "message")).toEqual([
      { kind: "message", id: `m${m1Id}`, message: m1Id, text: "First follow-up" },
      { kind: "message", id: `m${m2Id}`, message: m2Id, text: "Second follow-up" },
    ]);
  });

  test("remove at the same moment: removed before join never joins; remove after join returns started", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    const thread = openThread(alex);
    let removedId = 0, joinedId = 0;
    let removeAfterJoinResult: string | null = null;
    let stepCall = 0;

    const fetcher = (async (): Promise<Response> => {
      stepCall++;
      if (stepCall === 1) {
        removedId = enqueue(queue, alex, session, thread, "Take me back before join", 20).message;
        joinedId = enqueue(queue, alex, session, thread, "Keep this follow-up", 21).message;
        expect(queue.remove("alex", removedId, clock())).toBe("removed");
        return anthropicToolReply("c1", "list_repos", {});
      }
      // By step 2, joinedId was taken atomically — removing it now must refuse with "started".
      removeAfterJoinResult = queue.remove("alex", joinedId, clock());
      return anthropicTextReply("Done.");
    }) as typeof fetch;

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CONFIG, key: API_KEY,
      message: "Check", fetcher, clock,
    });
    expect(outcome).toMatchObject({ ok: true });
    expect(removeAfterJoinResult).toBe("started");
    expect(queue.get(removedId)).toMatchObject({ status: "cancelled", text: "" });
    expect(queue.get(joinedId)).toMatchObject({ status: "answered", text: "Keep this follow-up" });
    const saved = readLeadWork(store.listLeadMessages(thread.id, 10).at(-1)!.work)!;
    expect(saved.parts.filter(p => p.kind === "message").map(p => p.message)).toEqual([joinedId]);
  });

  test("Stop racing with join: before step-open requeues message; after step-open settles as answered and keeps work", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    const thread = openThread(alex);

    // Case A: Stop arrives AFTER takeJoinableMessages (join-pending) and BEFORE openLeadStep commits.
    let unsentMsgId = 0;
    let turnA = 0;
    let revalCalls = 0;
    const outcomeA = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CONFIG, key: API_KEY,
      message: "First question", clock,
      onAdmitted: id => { turnA = id; },
      revalidate: async () => {
        revalCalls++;
        // Call 1: before admission; 2: step 1; 3: after step 1; 4: before tool boundary join; 5: top of step 2 (right after join-pending!)
        if (revalCalls === 5) {
          expect(queue.get(unsentMsgId)).toMatchObject({ status: "answered", turnId: turnA });
          expect(store.failLiveLeadTurnsFor("alex", "stopped", clock(), true, turnA)).toBe(1);
        }
        return { ok: true };
      },
      fetcher: (async (): Promise<Response> => {
        unsentMsgId = enqueue(queue, alex, session, thread, "Must go back to waiting", 30).message;
        return anthropicToolReply("c1", "list_repos", {}, "Listing repos.");
      }) as typeof fetch,
    });
    expect(outcomeA).toMatchObject({ ok: false, failed: "superseded", message: LEAD_STOPPED_NOTICE });
    // Because Stop happened BEFORE step 2 opened, the message went back to waiting (pending=1, turn=NULL, status='queued')!
    expect(queue.get(unsentMsgId)).toMatchObject({ status: "queued", turnId: null, runner: null, text: "Must go back to waiting" });
    expect(store.handle.prepare("SELECT pending, turn FROM lead_message WHERE id = ?").get(unsentMsgId)).toEqual({ pending: 1, turn: null });
    // And the stopped turn's saved message kept step 1's work + "You stopped this answer." WITHOUT the unsent message!
    const stoppedA = store.listLeadMessages(thread.id, 10).find(m => m.turn === turnA && m.role === "assistant")!;
    expect(stoppedA.text).toBe(LEAD_STOPPED_NOTICE);
    expect(readLeadWork(stoppedA.work)!.parts.map(p => p.kind)).toEqual(["say", "work"]);
    expect(queue.remove("alex", unsentMsgId, clock())).toBe("removed");

    // Case B: Stop arrives AFTER step 2 opened (join-sent), while step 2's provider call is in flight.
    const sessionB = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    let sentMsgId = 0;
    let turnB = 0;
    let stepB = 0;
    const outcomeB = await runLeadTurn({
      store, who: alex, session: sessionB, thread, config: ANTHROPIC_CONFIG, key: API_KEY,
      message: "Second question", clock,
      onAdmitted: id => { turnB = id; },
      fetcher: (async (): Promise<Response> => {
        stepB++;
        if (stepB === 1) {
          sentMsgId = enqueue(queue, alex, sessionB, thread, "Sent to model before Stop", 31).message;
          return anthropicToolReply("c2", "list_repos", {}, "Checking repos again.");
        }
        // Step 2 already opened and marked sentMsgId as join-sent; Stop now!
        expect(store.failLiveLeadTurnsFor("alex", "stopped", clock(), true, turnB)).toBe(1);
        return anthropicTextReply("Late answer after stop.");
      }) as typeof fetch,
    });
    expect(outcomeB).toMatchObject({ ok: false, failed: "superseded", message: LEAD_STOPPED_NOTICE });
    // Already sent to the model but stopped before its answer came -> delivered with no answer (never answered, never auto-resent), and appears in saved work!
    expect(queue.get(sentMsgId)).toMatchObject({ status: "failed", turnId: turnB, runner: null, error: LEAD_STOPPED_NOTICE });
    const stoppedB = store.listLeadMessages(thread.id, 10).find(m => m.turn === turnB && m.role === "assistant")!;
    expect(stoppedB.text).toBe(LEAD_STOPPED_NOTICE);
    expect(readLeadWork(stoppedB.work)!.parts.map(p => p.kind)).toEqual(["say", "work", "message"]);
  });

  test("revoked person never joins and cannot run further tools", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    const thread = openThread(alex);
    let waitingId = 0;

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: ANTHROPIC_CONFIG, key: API_KEY,
      message: "Check", clock,
      fetcher: (async (): Promise<Response> => {
        waitingId = enqueue(queue, alex, session, thread, "Do not join after revoke", 40).message;
        store.revokeAccount("alex", "bob", clock());
        return anthropicToolReply("c1", "list_repos", {});
      }) as typeof fetch,
    });
    expect(outcome).toMatchObject({ ok: false, failed: "superseded" });
    // Queue row was NOT joined into the revoked turn (revocation cancelled/dropped waiting work, never answered it).
    expect(queue.get(waitingId)?.status ?? "cancelled").not.toBe("answered");
    expect(queue.get(waitingId)?.turnId ?? null).toBeNull();
  });

  test("restart with a joined message: crash while join-pending requeues; crash while join-sent stays answered; saved work reloads cleanly", async () => {
    const queue = new PersonalQueue(store);
    const session = openSession(alex, ANTHROPIC_CONFIG, API_KEY);
    const thread = openThread(alex);

    // Simulate a turn that took msgPending (join-pending) and msgSent (join-sent), then crashed past its deadline.
    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id,
      credentialKey: credentialKeyOf("anthropic-api", API_KEY), provider: "anthropic-api",
      reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 1_000,
    }, clock());
    if (!opened.ok) throw new Error("open failed");
    const started = store.startLeadTurn(opened.id, clock());
    if (!started.ok) throw new Error("start failed");

    const msgSent = enqueue(queue, alex, session, thread, "Already sent before crash", 50);
    const msgPending = enqueue(queue, alex, session, thread, "Taken but unsent before crash", 51);
    const meta: RunningTurnJoinMeta = {
      turnId: opened.id, generation: started.generation, approver: "alex", approverGeneration: alex.generation,
      session: session.id, thread: thread.id, ceilingDigest: alex.ceilingDigest,
      provider: ANTHROPIC_CONFIG.provider, model: ANTHROPIC_CONFIG.model, stepModel: ANTHROPIC_CONFIG.model,
      isQuick: false, channel: "console", automatic: false, context: null,
    };
    const taken = takeJoinableMessages(store, { who: alex, meta, now: clock() });
    expect(taken.map(m => m.message)).toEqual([msgSent.message, msgPending.message]);
    // Mark only msgSent as join-sent; leave msgPending as join-pending.
    store.handle.prepare("UPDATE lead_queue SET runner = ? WHERE message = ?").run(`join-sent:${opened.id}:${started.generation}`, msgSent.message);

    // Advance past deadline -> restart sweep + queue reconcile.
    clockMs += 10_000;
    expect(store.sweepStaleLeadTurns(clock())).toBe(1);
    queue.reconcile(clock(), 60_000);

    expect(queue.get(msgSent.message)).toMatchObject({ status: "failed", turnId: opened.id, runner: null, error: LEAD_FAILURE_COPY.crashed });
    expect(queue.get(msgPending.message)).toMatchObject({ status: "queued", turnId: null, runner: null });
    expect(store.handle.prepare("SELECT pending, turn FROM lead_message WHERE id = ?").get(msgPending.message)).toEqual({ pending: 1, turn: null });
  });

  test("nothing from another person or another thread ever joins, and non-joinable cases wait with plain details and run right after in order", async () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const sessionAlex = openSession(alex, cfg, null);
    const sessionBob = openSession(bob, cfg, null);
    const threadA = openThread(alex);
    const threadB = openThread(alex, { kind: "task", key: "t-1" });
    const threadBob = openThread(bob);

    let otherThreadMsg = 0, bobMsg = 0, attachedMsg = 0, diffModelMsg = 0, diffTaskMsg = 0, behindMsg = 0;
    const seenByStep: string[][] = [];

    const subscriptionRunner: SubscriptionLeadRunner = async req => {
      seenByStep.push(req.history.filter(h => h.role === "operator").map(h => h.text));
      if (seenByStep.length === 1) {
        // Another person's waiting message (must never join).
        const bobBusy = store.openLeadTurn({
          approver: "bob", principal: bob, session: sessionBob.id, thread: threadBob.id,
          credentialKey: subscriptionCredentialKey("claude-subscription"), provider: "claude-subscription",
          reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000,
        }, clock());
        if (!bobBusy.ok) throw new Error("bob busy");
        bobMsg = enqueue(queue, bob, sessionBob, threadBob, "Bob private message", 60).message;

        // Same person, different thread.
        otherThreadMsg = enqueue(queue, alex, sessionAlex, threadB, "Question in task thread", 61, { task: "t-1" }).message;
        // Same thread, with a file attachment -> cannot join!
        attachedMsg = enqueue(queue, alex, sessionAlex, threadA, "See attached log", 62).message;
        store.handle.prepare(
          `INSERT INTO chat_attachment (id, account, origin, device_id, kind, mime, bytes, sha256, filename, state, thread, message, created_at)
           VALUES ('att_1', 'alex', 'console', NULL, 'file', 'text/plain', 12, ?, 'log.txt', 'attached', ?, ?, ?)`,
        ).run("0".repeat(64), threadA.id, attachedMsg, clock().toISOString());
        // Behind attachedMsg in same thread: different model, different task, and a plain message blocked behind them.
        diffModelMsg = enqueue(queue, alex, sessionAlex, threadA, "Use another model", 63, { model: "opus" }).message;
        diffTaskMsg = enqueue(queue, alex, sessionAlex, threadA, "Focus on task t-1", 64, { task: "t-1" }).message;
        behindMsg = enqueue(queue, alex, sessionAlex, threadA, "Plain follow-up behind attachments", 65).message;

        return { ok: true, answer: { text: "Checking.", calls: [{ id: "r1", name: "list_repos", args: {} }], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
      }
      return { ok: true, answer: { text: "Finished first turn.", calls: [], tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null } };
    };

    const outcome = await runLeadTurn({
      store, who: alex, session: sessionAlex, thread: threadA, config: cfg, key: null,
      message: "Start turn", subscriptionRunner, clock,
    });
    expect(outcome).toMatchObject({ ok: true, reply: "Finished first turn.", steps: 2 });
    // None of those messages joined the running turn!
    expect(seenByStep[1]).toEqual(["Start turn"]);
    expect(queue.get(bobMsg)).toMatchObject({ status: "queued" });
    expect(queue.get(otherThreadMsg)).toMatchObject({ status: "queued", error: "Waiting: Waiting for another conversation" });
    expect(queue.get(attachedMsg)).toMatchObject({ status: "queued", error: "Waiting: Has files or images" });
    expect(queue.get(diffModelMsg)).toMatchObject({ status: "queued", error: "Waiting: Different model" });
    expect(queue.get(diffTaskMsg)).toMatchObject({ status: "queued", error: "Waiting: Different task" });
    expect(queue.get(behindMsg)).toMatchObject({ status: "queued" });

    // Now the personal queue runtime runs the non-joinable waiting messages right after, in exact order!
    const ranOrder: string[] = [];
    const runtime = createPersonalQueueRuntime({
      store, evidenceRoot: "/nowhere", clock,
      provider: () => ({ config: cfg, key: null }),
      admittedReposFor: () => [REPO, OTHER_REPO],
      contextStands: () => true,
      names: { project: p => p, modes: {} },
      subscriptionRunner: async req => {
        const lastOp = req.history.filter(h => h.role === "operator").map(h => h.text);
        ranOrder.push(lastOp.at(-1)!);
        return { ok: true, answer: { text: `Answered ${ranOrder.length}`, calls: [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } };
      },
    });
    // First drain claims otherThreadMsg (oldest in alex's backlog).
    await runtime.drain();
    // Second drain claims attachedMsg (has files, doesn't pull diffModelMsg).
    await runtime.drain();
    // Third drain claims diffModelMsg (different model).
    await runtime.drain();
    // Fourth drain claims diffTaskMsg.
    await runtime.drain();
    // Fifth drain claims behindMsg.
    await runtime.drain();
    await runtime.close();

    expect(ranOrder[0]).toContain("Question in task thread");
    expect(ranOrder[1]).toBe("See attached log");
    expect(ranOrder[2]).toBe("Use another model");
    expect(ranOrder[3]).toContain("Focus on task t-1");
    expect(ranOrder[4]).toBe("Plain follow-up behind attachments");
  });

  test.each([true, false])("a crew post precedes the queued question and its answer, with live registration %s", async registered => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);
    let userMsgId = 0;
    let steps = 0;

    const subscriptionRunner: SubscriptionLeadRunner = async req => {
      steps++;
      if (steps === 1) {
        clockMs += 2000;
        const live = store.liveLeadTurnFor("alex")!;
        if (!registered) unregisterRunningLeadTurn(live.id, live.generation);
        const queued = enqueue(queue, alex, session, thread, "User message during automatic update", 70);
        const stale = {
          turnId: live.id, generation: live.generation, approver: "alex", approverGeneration: alex.generation,
          session: session.id, thread: thread.id, ceilingDigest: alex.ceilingDigest, provider: cfg.provider,
          model: cfg.model, stepModel: cfg.model, isQuick: false, channel: "console", automatic: false, context: null,
        };
        expect(takeJoinableMessages(store, { who: alex, meta: stale, now: clock() })).toEqual([]);
        userMsgId = queued.message;
        expect(queued.error).toBe("Waiting: Waiting for automatic update to finish");
        return { ok: true, answer: { text: "", calls: [{ id: "a1", name: "list_repos", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
      }
      expect(req.history.some(h => h.role === "operator" && h.text.includes("User message during automatic update"))).toBe(false);
      clockMs += 3000;
      return { ok: true, answer: { text: "Automatic update summary.", calls: [], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
    };

    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null,
      message: LEAD_FOLLOW_MESSAGE, automatic: true, updateTasks: ["t-1"],
      crewFacts: [{ task: "t-1", active: "t-1", state: "stalled", result: null, checks: null, run: null, action: null, decision: null }],
      subscriptionRunner, clock,
    });
    expect(outcome).toMatchObject({ ok: true, steps: 2 });
    expect(queue.get(userMsgId)).toMatchObject({ status: "queued", turnId: null });
    const post = store.listLeadMessages(thread.id, 10).find(row => row.role === "assistant")!;
    expect(post).toMatchObject({ role: "assistant", createdAt: clock().toISOString() });
    expect(displayLeadMessages(store.listLeadMessages(thread.id, 10)).map(m => m.id)).toEqual([post.id, userMsgId]);
    expect(store.listLeadMessages(thread.id, 1)[0]!.id).toBe(userMsgId);
    expect(queue.get(userMsgId)?.createdAt).toBe(new Date(T0.getTime() + 2000).toISOString());
    // A quick answer may arrive on the very tick the queue was released.
    if (registered) clockMs += 5000;
    const runtime = createPersonalQueueRuntime({
      store, evidenceRoot: "/nowhere", clock, provider: () => ({ config: cfg, key: null }),
      admittedReposFor: () => [REPO, OTHER_REPO], contextStands: () => true, names: { project: p => p, modes: {} },
      subscriptionRunner: async () => ({ ok: true, answer: { text: "Your answer.", calls: [], tokensIn: 1, tokensOut: 1, reportedCostMicrousd: null } }),
    });
    try { await runtime.drain(); } finally { await runtime.close(); }
    const answer = store.listLeadMessages(thread.id, 10).at(-1)!;
    expect(answer.text).toBe("Your answer.");
    const order = [post.id, userMsgId, answer.id];
    expect(displayLeadMessages(store.listLeadMessages(thread.id, 10)).map(m => m.id)).toEqual(order);
    expect(displayLeadMessages(store.listVisibleLeadMessages(thread.id, 2)).map(m => m.id)).toEqual(order.slice(1));
    let before: string | null = null;
    for (const id of order.reverse()) {
      const page = readTimeline(store, alex, "lead:" + thread.id, { limit: 1, ...(before ? { before } : {}) });
      if (!page.ok) throw Error(page.reason);
      expect(page.window.items.map(m => m.key)).toEqual(["lm:" + id]);
      before = page.window.older;
    }
    expect(before).toBeNull();
  });

  async function crewPost(end: "posted" | "timeout" | "swept" = "posted") {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const session = openSession(alex, cfg, null), thread = openThread(alex);
    let step = 0, waiting = 0, swept = 0;
    const result = await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null, clock, message: LEAD_FOLLOW_MESSAGE, automatic: true, updateTasks: ["t-1"],
      subscriptionRunner: async () => {
        if (++step === 1) {
          clockMs += 2000;
          if (end !== "posted") waiting = enqueue(new PersonalQueue(store), alex, session, thread, "What should I check?", 91).message;
          return { ok: true, answer: { text: "", tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null,
            calls: [{ id: "hold", name: "propose_hold", args: { task: "t-1", reason: "Wait for review" } }] } };
        }
        clockMs += 3000;
        if (end === "swept") {
          clockMs = Date.parse(store.liveLeadTurnFor("alex")!.deadlineAt) + 1;
          swept = store.sweepStaleLeadTurns(clock());
        }
        return end === "posted"
          ? { ok: true, answer: { text: "Review the hold.", calls: [], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } }
          : { ok: false, problem: "timeout" };
      },
    });
    if (end === "swept") expect(swept).toBe(1);
    else if (end === "timeout") expect(result).toMatchObject({ ok: false, failed: "timeout" });
    else expect(result).toMatchObject({ ok: true });
    const post = store.listLeadMessages(thread.id, 10).find(m => m.role === "assistant")!;
    expect(post).toMatchObject({ createdAt: clock().toISOString() });
    return { thread: thread.id, key: "lead:" + thread.id, waiting, post };
  }

  test("a crew post at the oldest visible boundary never repeats on the previous page", async () => {
    const { thread, key, post } = await crewPost();
    clockMs += 1000;
    const aside = store.handle.prepare("INSERT INTO thread_aside(thread_key, account, text, origin, created_at) VALUES (?, 'alex', 'Review this', 'console', ?)")
      .run(key, clock().toISOString()).lastInsertRowid;
    clockMs += 1000;
    const newer = store.appendLeadMessage({ thread, turn: null, role: "operator", text: "Thanks" }, clock());
    const shown = displayLeadMessages(store.listVisibleLeadMessages(thread, 2));
    expect(shown.map(m => m.id)).toEqual([post.id, newer]);
    const window = () => threadWindowExtras(store, alex, key, {}, 2, shown);
    expect(window()).toMatchObject({ older: null, extras: [{ key: "aside:" + aside }] });
    const earlier = store.appendLeadMessage({ thread, turn: null, role: "operator", text: "Earlier note" }, new Date(T0.getTime() - 1000));
    const page = readTimeline(store, alex, key, { before: window().older });
    expect(page.ok && page.window.items.map(m => m.key)).toEqual(["lm:" + earlier]);
  });

  test("reading a crew update on the timeline keeps it out of the next update on another device", async () => {
    const { thread, key, post } = await crewPost();
    const read = readTimeline(store, alex, key, { limit: 1 });
    if (!read.ok) throw Error(read.reason);
    const item = read.window.items[0]!;
    expect(item.key).toBe("lm:" + post.id);
    expect(recordThreadOpening(store, alex, key, { key: item.key, at: item.at }, clock(), {}, () => true, () => true)?.changed).toBe(true);
    clockMs += 1000;
    store.appendLeadMessage({ thread, turn: null, role: "assistant", text: "Done", activity: "Automatic update · 1 task" }, clock());
    const shown = displayLeadMessages(store.listLeadMessages(thread, 10));
    expect(shown[0]?.earlierUpdate).toBeUndefined();
    expect(shown[1]?.carried).toBeUndefined();
    expect(item.at).toBe(post.createdAt);
  });

  test.each(["timeout", "swept"] as const)("a stopped crew turn keeps its proposal above a waiting question (%s)", async end => {
    const { thread, key, waiting, post } = await crewPost(end);
    const expected = [post.id, waiting];
    const shown = displayLeadMessages(store.listLeadMessages(thread, 10));
    expect(shown.map(m => m.id)).toEqual(expected);
    expect(proposalsFor(shown[0]!, store.listLeadProposals(thread))).toMatchObject([{ kind: "hold", state: "pending" }]);
    expect(displayLeadMessages(store.listVisibleLeadMessages(thread, 2)).map(m => m.id)).toEqual(expected);
    const read = readTimeline(store, alex, key, { limit: 2 });
    expect(read.ok && read.window.items.map(m => m.key)).toEqual(expected.map(id => "lm:" + id));
  });

  test("a crew turn swept before it posts leaves no orphaned chat reply", async () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const session = openSession(alex, cfg, null), thread = openThread(alex);
    let swept = 0;
    await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null, clock, message: LEAD_FOLLOW_MESSAGE, automatic: true,
      subscriptionRunner: async () => {
        clockMs = Date.parse(store.liveLeadTurnFor("alex")!.deadlineAt) + 1;
        swept = store.sweepStaleLeadTurns(clock());
        return { ok: false, problem: "timeout" };
      },
    });
    expect(swept).toBe(1);
    expect(store.listLeadMessages(thread.id, 10)).toEqual([]);
  });

  test("joined message updates ctx.operatorMessage verbatim (used by propose_task) and narrows authority", async () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    const queue = new PersonalQueue(store);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);
    let sawMachineActorOnStep2 = false;
    let step = 0;

    const subscriptionRunner: SubscriptionLeadRunner = async () => {
      step++;
      if (step === 1) {
        enqueue(queue, alex, session, thread, "File a task to fix the sidebar overflow on mobile", 80);
        return { ok: true, answer: { text: "Checking repos.", calls: [{ id: "p1", name: "list_repos", args: {} }], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
      }
      if (step === 2) {
        return {
          ok: true,
          answer: {
            text: "Drafting task.",
            calls: [{
              id: "p2",
              name: "propose_task",
              args: {
                repo: "r1",
                title: "Fix sidebar overflow",
                goal: "Prevent sidebar overflow on mobile screens",
                acceptance: [{ id: "c1", statement: "Sidebar fits mobile width", evidence: ["screenshot"] }],
              },
            }],
            tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null,
          },
        };
      }
      return { ok: true, answer: { text: "Drafted the task card.", calls: [], tokensIn: 5, tokensOut: 5, reportedCostMicrousd: null } };
    };

    let viewCalled = false;
    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null,
      message: "Check what projects we have",
      view: () => { viewCalled = true; return { ok: true, body: {} }; },
      subscriptionRunner, clock,
      onProgress: event => {
        if (event.kind === "tool" && event.step === 2) sawMachineActorOnStep2 = machineActing();
      },
    });
    expect(outcome).toMatchObject({ ok: true, proposals: 1 });
    expect(sawMachineActorOnStep2).toBe(true);
    expect(viewCalled).toBe(false);
    const proposals = store.listLeadProposals(thread.id);
    expect(proposals).toHaveLength(1);
    const intent = proposals[0]!.payload["handoffIntent"] as { userWords?: string } | undefined;
    expect(intent?.userWords).toContain("File a task to fix the sidebar overflow on mobile");
  });

  test("Stop keeps work parts + settled streaming words, drops proposals/asks, sets true failure copy, and feeds bounded secret-checked DATA to next turn", async () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    loadOrCreateCompanionHostKeys(store.handle, T0);
    const queue = new PersonalQueue(store);
    const liveTurns = new Map<number, LiveTurn>();
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, {
      deviceId: "dev-stop", accountName: "alex", deviceName: "iPhone",
      phoneStaticPub: Buffer.alloc(32, 1), deviceRelayPub: Buffer.alloc(32, 2), devicePsk: Buffer.alloc(32, 3),
      recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation,
      createdAt: clock().toISOString(),
    });
    expect(activatePendingDevice(store, "dev-stop", clock())).toBe("activated");
    const phone: PairedDevicePrincipal = {
      kind: "paired-device", deviceId: "dev-stop", accountName: "alex",
      workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration, requestFromThisComputer: false,
    };
    const enablement = (): ChatEnablement => ({
      ok: true, billing: "subscription", config: cfg as ChatConfig & { provider: "claude-subscription" },
      key: null, keySource: null, price: null, credentialKey: subscriptionCredentialKey("claude-subscription"),
    });
    let kicked = 0;
    const chat = createCompanionChat({
      runtime: {
        store, clock, managedRepos: () => [REPO], visible: r => r === REPO, chatEnablement: enablement,
        familyOf: task => store.taskFamilyOf(task, [REPO], false),
      },
      queue: { queue, kick: () => { kicked++; } },
      liveTurns, nowMs: () => clockMs, watchPollMs: 60_000,
    });

    const sent = chat.chatSend(phone, { thread: { kind: "lead" }, text: "Inspect tasks", idempotencyKey: "00000000-0000-4000-8000-000000000001" }) as { message: number; delivery: { state: string } };
    expect(sent.delivery).toEqual({ state: "saved", detail: null });

    const claim = queue.claimNext("personal:phone", clock())!;
    const session = store.getLeadSession(claim.session)!;
    const thread = store.getLeadThread(claim.thread)!;
    const liveWork = createLeadWorkLog({ asked: claim.text });
    const liveReply = createLiveReply({ asked: claim.text });
    const liveEntry: LiveTurn = { steps: [], done: false, ok: false, listeners: new Set(), startedAt: clockMs, reply: liveReply, work: liveWork };
    liveTurns.set(thread.id, liveEntry);

    let activeTurnId = 0;
    let stepNum = 0;
    const outcome = await runLeadTurn({
      store, who: alex, session, thread, config: cfg, key: null,
      message: claim.text, requestId: claim.requestId, queuedMessageId: claim.message,
      queueClaim: { message: claim.message, runner: claim.runner, generation: claim.generation },
      onAdmitted: id => {
        activeTurnId = id;
        liveEntry.turn = id;
        if (!queue.bindTurn(claim, id)) throw new Error("bind");
      },
      onProgress: event => { liveReply.push(event); liveWork.push(event); },
      subscriptionRunner: async req => {
        stepNum++;
        if (stepNum === 1) {
          return {
            ok: true,
            answer: {
              text: "Checking your repos and drafting a card.",
              calls: [
                { id: "s1", name: "list_repos", args: {} },
                { id: "s2", name: "propose_task", args: { repo: REPO, title: "Draft card to drop", goal: "Drop on stop" } },
              ],
              tokensIn: 10, tokensOut: 10, reportedCostMicrousd: null,
            },
          };
        }
        // Stream settled partial text, then stop via companion chatStop!
        req.onText?.("I found the alpha repository and started reviewing ");
        expect(chat.chatStop(phone, { thread: { kind: "lead" }, turn: activeTurnId })).toBe(true);
        // Abort signal fired immediately on Stop.
        expect(req.signal?.aborted).toBe(true);
        return { ok: false, problem: "timeout", quiet: false };
      },
      clock,
    });

    expect(outcome).toMatchObject({ ok: false, failed: "superseded", message: LEAD_STOPPED_NOTICE });
    expect(kicked).toBeGreaterThanOrEqual(1);
    // Proposals dropped immediately; no pending card survives Stop.
    expect(store.listLeadProposals(thread.id)).toEqual([]);
    // Queue row records stopped delivery with no answer (NEVER falsely "answered" and NEVER "not_sent")!
    expect(queue.get(sent.message)).toMatchObject({ status: "failed", turnId: activeTurnId, error: LEAD_STOPPED_NOTICE });
    const phoneRead = chat.chatRead(phone, { thread: { kind: "lead" } }) as {
      messages: { id: number; role: string; text: string; delivery?: { state: string; detail: string | null }; work?: { parts: { kind: string; text?: string }[] } }[];
    };
    const opRow = phoneRead.messages.find(m => m.id === sent.message)!;
    expect(opRow.delivery).toEqual({ state: "stopped", detail: LEAD_STOPPED_NOTICE });
    const stoppedRow = phoneRead.messages.find(m => m.role === "assistant")!;
    expect(stoppedRow.text).toBe(LEAD_STOPPED_NOTICE);
    expect(stoppedRow.work?.parts.map(p => p.kind)).toEqual(["say", "work", "say"]);
    expect(stoppedRow.work?.parts[2]?.text).toContain("I found the alpha repository");

    // Next turn's history carries what the stopped turn said + finished steps as bounded DATA.
    const nextHistory = historyFor(store, thread.id);
    const stoppedHist = nextHistory.find(h => h.role === "assistant")!;
    expect(stoppedHist.role).toBe("assistant");
    if (stoppedHist.role === "assistant") {
      expect(stoppedHist.text).toContain("DATA (earlier stopped answer");
      expect(stoppedHist.text).toContain("Checking your repos and drafting a card.");
      expect(stoppedHist.text).toContain("I found the alpha repository");
      expect(stoppedHist.text).toContain("Step:");
      expect(stoppedHist.text).toContain(LEAD_STOPPED_NOTICE);
      expect(Buffer.byteLength(stoppedHist.text, "utf8")).toBeLessThanOrEqual(STOPPED_HISTORY_CAP_BYTES);
    }

    // Every failure reason has its own true plain-English copy (and stopped never says "from another window").
    expect(leadFailureText("stopped")).toBe(LEAD_STOPPED_NOTICE);
    expect(leadFailureText("stopped")).not.toContain("from another window");
    expect(leadFailureText("superseded")).toBe(LEAD_FAILURE_COPY.superseded);
    expect(leadFailureText("ended")).toBe(LEAD_FAILURE_COPY.conversationEnded);
    expect(leadFailureText("rotated")).toBe(LEAD_FAILURE_COPY.rotated);
    expect(leadFailureText("revoked")).toBe(LEAD_FAILURE_COPY.ended);
    expect(leadFailureText("crashed")).toBe(LEAD_FAILURE_COPY.crashed);
    expect(leadFailureText("timeout")).toBe(LEAD_FAILURE_COPY.tooLong);
    expect(leadFailureText("taken-back")).toBe(LEAD_FAILURE_COPY.takenBack);
  });

  test("chatSnapshot suppresses stale step-1 text right after a join and engine-chat shows Will be read next", () => {
    const work = createLeadWorkLog({ asked: "Initial" });
    const reply = createLiveReply({ asked: "Initial" });
    const turn: LiveTurn = { steps: [], done: false, ok: false, listeners: new Set(), startedAt: clockMs, turn: 1, reply, work };
    const push = (e: LeadProgress) => { reply.push(e); work.push(e); };
    push({ kind: "step", turn: 1, step: 1 });
    push({ kind: "text", turn: 1, step: 1, text: "First draft reply.", final: true });
    expect(chatSnapshot(turn)).toMatchObject({ phase: "writing", text: "First draft reply." });

    // Message joins at no-calls boundary -> step 2 begins thinking.
    push({ kind: "message", turn: 1, message: 99, text: "Wait, also check tests" });
    push({ kind: "step", turn: 1, step: 2 });
    const afterJoin = chatSnapshot(turn);
    expect(afterJoin.phase).toBe("working");
    expect(afterJoin.text).toBe("");
    expect(afterJoin.work?.now).toBe("Thinking");
    expect(afterJoin.work?.parts).toEqual([
      { kind: "say", id: "s1", text: "First draft reply." },
      { kind: "message", id: "m99", message: 99, text: "Wait, also check tests" },
    ]);

    // engine-chat defaults queued detail to "Will be read next" while a turn is pending.
    const queue = new PersonalQueue(store);
    const cfg = { ...SUB_CONFIG("claude-subscription"), model: "opus", effort: "high" as const };
    store.setChatConfig(cfg, "alex", T0);
    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);
    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id,
      credentialKey: subscriptionCredentialKey("claude-subscription"), provider: cfg.provider,
      reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 25_000_000, deadlineMs: 60_000,
    }, clock());
    if (!opened.ok) throw new Error("open failed");
    const row = enqueue(queue, alex, session, thread, "Queued while live", 90);
    expect(row.error).toBe("Waiting: " + WILL_BE_READ_NEXT);
    expect(waitingDetailForRow(store, row, store.getLeadTurn(opened.id), [], { ...cfg, effort: null })).toBe("Different model");
    const projected = leadChatOf({
      room: "chat", session: session.id, leadName: "Lead", canSend: true, problem: null, project: null,
      messages: store.listLeadMessages(thread.id, 10), proposals: [], decisions: new Map(),
      pending: store.getLeadTurn(opened.id), ask: null, asks: new Map(),
      queue: new Map([[row.message, { ...row, error: null }]]),
    });
    expect(projected.queued).toEqual([{ id: row.message, text: "Queued while live", status: "queued", detail: WILL_BE_READ_NEXT }]);
  });

  test("stoppedTurnHistoryText strips secrets and enforces STOPPED_HISTORY_CAP_BYTES", () => {
    const fakeSecret = ["ghp_", "A".repeat(36)].join("");
    const workWithSecret = JSON.stringify({
      v: 1, ms: 400,
      parts: [
        { kind: "say", id: "s1", text: "Checked the repo." },
        { kind: "say", id: "s2", text: `Leaked token ${fakeSecret}` },
        { kind: "work", id: "w1", summary: "Read 1 task", calls: [{ id: "c1", label: "Read task t-1", state: "succeeded", found: "open" }] },
      ],
    });
    const cleaned = stoppedTurnHistoryText(workWithSecret);
    const crashed = stoppedTurnHistoryText(JSON.stringify({ v: 1, ms: 400,
      parts: [{ kind: "say", id: "s1", text: "Checked.\nNext line." }] }), undefined, "crashed");
    expect(crashed).toContain("> Said: Checked.\n> Next line.");
    expect(cleaned).not.toContain(fakeSecret);
    expect(cleaned).toContain("Checked the repo.");
    expect(cleaned).toContain("Step: Read task t-1 (open)");

    // Split secret across adjacent parts must be dropped whole.
    const splitWork = JSON.stringify({
      v: 1, ms: 400,
      parts: [
        { kind: "say", id: "s1", text: "ghp_AAAAAAAAAAAAAAAAAA" },
        { kind: "say", id: "s2", text: "AAAAAAAAAAAAAAAAAA" },
      ],
    });
    expect(stoppedTurnHistoryText(splitWork)).toBe(LEAD_STOPPED_NOTICE);

    // Oversized work is strictly clipped within STOPPED_HISTORY_CAP_BYTES.
    const hugeWork = JSON.stringify({
      v: 1, ms: 400,
      parts: Array.from({ length: 25 }, (_, i) => ({ kind: "say", id: `s${i + 1}`, text: `Finding ${i}: ${"x".repeat(300)}` })),
    });
    const bounded = stoppedTurnHistoryText(hugeWork);
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(STOPPED_HISTORY_CAP_BYTES);
    expect(bounded).toContain(LEAD_STOPPED_NOTICE);
    expect(bounded).toContain("Finding 24:");
    expect(bounded.indexOf("Finding 23:")).toBeLessThan(bounded.indexOf("Finding 24:"));
    const emoji = stoppedTurnHistoryText(JSON.stringify({ v: 1, ms: 400,
      parts: [{ kind: "say", id: "s1", text: "📝".repeat(800) }] }), "Interrupted", "crashed");
    expect(emoji).toContain("📝");
    expect(emoji.isWellFormed()).toBe(true);
    expect(Buffer.byteLength(emoji)).toBeLessThanOrEqual(STOPPED_HISTORY_CAP_BYTES);
  });

  test("cancelFallenJoinedPhoneWork ends a live turn whose joined phone message lost standing", () => {
    const cfg = SUB_CONFIG("claude-subscription");
    store.setChatConfig(cfg, "alex", T0);
    loadOrCreateCompanionHostKeys(store.handle, T0);
    const queue = new PersonalQueue(store);
    const identity = store.workspaceIdentity();
    savePendingDevice(store.handle, {
      deviceId: "dev-join-revoke", accountName: "alex", deviceName: "iPhone",
      phoneStaticPub: Buffer.alloc(32, 3), deviceRelayPub: Buffer.alloc(32, 4), devicePsk: Buffer.alloc(32, 5),
      recoveryGeneration: identity.recoveryGeneration, accountGeneration: store.accountOf("alex")!.generation,
      createdAt: clock().toISOString(),
    });
    expect(activatePendingDevice(store, "dev-join-revoke", clock())).toBe("activated");

    const session = openSession(alex, cfg, null);
    const thread = openThread(alex);
    const opened = store.openLeadTurn({
      approver: "alex", principal: alex, session: session.id, thread: thread.id,
      credentialKey: subscriptionCredentialKey("claude-subscription"), provider: "claude-subscription",
      reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000,
    }, clock());
    if (!opened.ok) throw new Error("open");
    const started = store.startLeadTurn(opened.id, clock());
    if (!started.ok) throw new Error("start");

    const queued = queue.queueFromPhone({
      approver: "alex", approverGeneration: alex.generation, session: session.id, ceilingDigest: alex.ceilingDigest,
      thread: thread.id, text: "Phone follow-up", requestId: REQUEST_ID(99), context: null,
      origin: {
        deviceId: "dev-join-revoke", account: "alex", accountGeneration: alex.generation,
        workspaceId: identity.id, recoveryGeneration: identity.recoveryGeneration,
        idempotencyKey: "00000000-0000-4000-8000-000000000099", requestHash: "h".repeat(64),
        session: session.id, thread: thread.id, threadKey: "lead",
      },
    }, clock());
    if (queued.kind !== "queued") throw new Error("phone queue failed");

    const meta: RunningTurnJoinMeta = {
      turnId: opened.id, generation: started.generation, approver: "alex", approverGeneration: alex.generation,
      session: session.id, thread: thread.id, ceilingDigest: alex.ceilingDigest,
      provider: cfg.provider, model: cfg.model, stepModel: cfg.model,
      isQuick: false, channel: "console", automatic: false, context: null,
    };
    const taken = takeJoinableMessages(store, { who: alex, meta, now: clock() });
    expect(taken.map(m => m.message)).toEqual([queued.row.message]);
    // Revoke the iPhone mid-turn -> cancelFallenJoinedPhoneWork kills the turn immediately!
    revokePairedDeviceRecord(store.handle, "dev-join-revoke", clock(), "removed");
    expect(cancelFallenJoinedPhoneWork(store, clock())).toBe(1);
    expect(store.getLeadTurn(opened.id)).toMatchObject({ state: "failed", failureReason: "revoked" });
  });
});
