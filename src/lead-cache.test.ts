import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, setLeadQuickAnswers, type ChatConfig, type Store } from "./store.js";
import { addApprover } from "./scope.js";
import { verifyApproverStanding, type VerifiedApprover } from "./principal.js";
import { runLeadTurn } from "./lead.js";
import { credentialKeyOf, parseLeadProviderWrapper, subscriptionCredentialKey } from "./converse.js";
import { performSubscriptionLeadRequest } from "./subscription-chat.js";
import { formatLeadCacheLines, leadCacheReport, leadPrefixSha, listLeadSteps, recordLeadStep } from "./lead-cache.js";
import { runOperate } from "./operate.js";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { LEAD_TOOL_SCHEMAS } from "./lead-tools.js";
import { SONNET } from "./model-choices.js";

let store: Store;
let dir: string;
const BASE_NOW = new Date("2026-12-09T12:00:00.000Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lead-cache-"));
  store = openStore(join(dir, "orders.db"));
});
afterEach(async () => {
  await new Promise<void>(resolve => setImmediate(resolve));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function setupPrincipal(): VerifiedApprover {
  const added = addApprover(store, "alex", BASE_NOW);
  if (!added.ok) throw new Error("addApprover failed");
  const generation = store.accountOf("alex")?.generation ?? -1;
  const verified = verifyApproverStanding(store, "alex", generation, []);
  if (!verified.ok) throw new Error(`verifyApproverStanding failed: ${verified.reason}`);
  return verified.who;
}

function openSession(who: VerifiedApprover, credentialKey: string, ceilingMicrousd: number, now: Date) {
  const id = store.mintLeadSession(
    { approver: who.name, approverGeneration: who.generation, credentialKey, ceilingMicrousd, ceilingDigest: who.ceilingDigest, termsDigest: "t".repeat(64) },
    now,
  );
  const row = store.getLeadSession(id);
  if (row === null) throw new Error("no session");
  return row;
}

function seedTurn(who: VerifiedApprover, provider: ChatConfig["provider"], now: Date): number {
  const credentialKey = provider === "anthropic-api" || provider === "openrouter-api"
    ? credentialKeyOf(provider, "sk-ant-test-key-0123456789abcdef")
    : subscriptionCredentialKey(provider);
  const session = openSession(who, credentialKey, 50_000_000, now);
  const thread = store.openLeadThread(who.name, who.ceilingDigest, now).thread;
  const opened = store.openLeadTurn({ approver: who.name, session: session.id, thread: thread.id, credentialKey, reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 50_000_000, deadlineMs: 60_000, provider }, now);
  if (!opened.ok) throw new Error(`openLeadTurn failed: ${opened.reason}`);
  return opened.id;
}

const directAnswer = (content: unknown[], usage: Record<string, unknown>) =>
  new Response(JSON.stringify({
    type: "message",
    model: "claude-opus-5",
    content,
    usage,
  }), { status: 200, headers: { "content-type": "application/json" } });

describe("lead_step per-step cache ledger recording", () => {
  test("records one lead_step row per direct Anthropic step with cache_read, cache_write, uncached_in, output, ttl and stable prefix_sha", async () => {
    const who = setupPrincipal();
    const key = "sk-ant-test-key-0123456789abcdef";
    const config: ChatConfig = {
      provider: "anthropic-api",
      model: "claude-opus-5",
      priceInMicrousd: 15,
      priceOutMicrousd: 75,
      dailyTurns: 50,
      weeklyCeilingMicrousd: 200_000_000,
      updatedAt: BASE_NOW.toISOString(),
      updatedBy: "alex",
    };
    const credentialKey = credentialKeyOf("anthropic-api", key);
    const session = openSession(who, credentialKey, 200_000_000, BASE_NOW);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;
    let tick = BASE_NOW.getTime();
    const responses = [
      directAnswer([{ type: "tool_use", id: "t1", name: "find_tools", input: { query: "flows" } }], {
        input_tokens: 120,
        cache_creation_input_tokens: 4_000,
        cache_read_input_tokens: 0,
        output_tokens: 60,
        cache_creation: { ephemeral_5m_input_tokens: 4_000, ephemeral_1h_input_tokens: 0 },
      }),
      directAnswer([{ type: "text", text: "Checked." }], {
        input_tokens: 90,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 4_000,
        output_tokens: 45,
      }),
    ];
    const bodies: string[] = [];
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body ?? ""));
      tick += 250;
      return responses.shift()!;
    }) as unknown as typeof fetch;

    const out = await runLeadTurn({
      store,
      who,
      session,
      thread,
      config,
      key,
      message: "what flows are configured?",
      fetcher,
      clock: () => new Date(tick),
    });
    expect(out).toMatchObject({ ok: true, steps: 2 });
    if (!out.ok) throw new Error("turn failed");

    await new Promise<void>(resolve => setImmediate(resolve));
    const rows = listLeadSteps(store, out.turn);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      replyId: out.turn,
      step: 1,
      path: "direct",
      provider: "anthropic-api",
      model: "claude-opus-5",
      effort: "medium",
      cacheRead: 0,
      cacheWrite: 4_000,
      uncachedIn: 120,
      output: 60,
      ttl: "5m",
    });
    expect(rows[0]!.ms).toBeGreaterThanOrEqual(250);
    expect(rows[1]).toMatchObject({
      replyId: out.turn,
      step: 2,
      path: "direct",
      provider: "anthropic-api",
      model: "claude-opus-5",
      effort: "medium",
      cacheRead: 4_000,
      cacheWrite: 200,
      uncachedIn: 90,
      output: 45,
      ttl: "5m",
    });
    expect(bodies.map(body => (JSON.parse(body) as { output_config?: { effort?: string } }).output_config)).toEqual([
      { effort: "medium" },
      { effort: "medium" },
    ]);
    // Supported direct Anthropic keeps tools[] fixed, so prefix_sha is identical across steps.
    expect(rows[0]!.prefixSha).toMatch(/^[a-f0-9]{64}$/);
    expect(rows[1]!.prefixSha).toBe(rows[0]!.prefixSha);
  });

  test("records quick and subscription paths with effort and honest nulls when a CLI does not report usage", async () => {
    const who = setupPrincipal();
    setLeadQuickAnswers(store, true, "alex", BASE_NOW);
    const claudeConfig: ChatConfig = {
      provider: "claude-subscription",
      model: "claude-opus-5",
      priceInMicrousd: null,
      priceOutMicrousd: null,
      dailyTurns: 50,
      weeklyCeilingMicrousd: 0,
      updatedAt: BASE_NOW.toISOString(),
      updatedBy: "alex",
    };
    const claudeCred = subscriptionCredentialKey("claude-subscription");
    const claudeSession = openSession(who, claudeCred, 0, BASE_NOW);
    const claudeThread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;

    const quickOut = await runLeadTurn({
      store,
      who,
      session: claudeSession,
      thread: claudeThread,
      config: claudeConfig,
      key: null,
      message: "what is running?",
      clock: () => BASE_NOW,
      subscriptionRunner: async () => ({
        ok: true,
        answer: {
          text: "Nothing running.",
          calls: [],
          tokensIn: 1_500,
          tokensOut: 25,
          reportedCostMicrousd: null,
          cacheReadTokens: 1_200,
          cacheWriteTokens: 100,
          uncachedInputTokens: 200,
          cacheTtl: "1h",
          usageReported: true,
        },
      }),
    });
    expect(quickOut).toMatchObject({ ok: true, steps: 1 });
    if (!quickOut.ok) throw new Error("quick turn failed");
    await new Promise<void>(resolve => setImmediate(resolve));
    const quickRows = listLeadSteps(store, quickOut.turn);
    expect(quickRows).toHaveLength(1);
    expect(quickRows[0]).toMatchObject({
      replyId: quickOut.turn,
      step: 1,
      path: "quick",
      provider: "claude-subscription",
      model: SONNET,
      effort: "low",
      cacheRead: 1_200,
      cacheWrite: 100,
      uncachedIn: 200,
      output: 25,
      ttl: "1h",
    });

    // Grok / unreported CLI: records NULL honestly for every unreported token column (never 0).
    const grokConfig: ChatConfig = {
      provider: "grok-subscription",
      model: "default",
      priceInMicrousd: null,
      priceOutMicrousd: null,
      dailyTurns: 50,
      weeklyCeilingMicrousd: 0,
      updatedAt: BASE_NOW.toISOString(),
      updatedBy: "alex",
    };
    const grokCred = subscriptionCredentialKey("grok-subscription");
    const grokSession = openSession(who, grokCred, 0, BASE_NOW);
    const grokThread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;
    const grokOut = await runLeadTurn({
      store,
      who,
      session: grokSession,
      thread: grokThread,
      config: grokConfig,
      key: null,
      message: "summarize status",
      clock: () => BASE_NOW,
      subscriptionRunner: async req => performSubscriptionLeadRequest(req, async () => ({
        code: 0,
        stdout: JSON.stringify({ text: "All quiet.", calls: [] }),
        stderr: "",
        timedOut: false,
        notFound: false,
      })),
    });
    expect(grokOut).toMatchObject({ ok: true, steps: 1 });
    if (!grokOut.ok) throw new Error("grok turn failed");
    await new Promise<void>(resolve => setImmediate(resolve));
    const grokRows = listLeadSteps(store, grokOut.turn);
    expect(grokRows).toHaveLength(1);
    expect(grokRows[0]).toMatchObject({
      replyId: grokOut.turn,
      step: 1,
      path: "subscription",
      provider: "grok-subscription",
      model: "default",
      effort: "medium",
      cacheRead: null,
      cacheWrite: null,
      uncachedIn: null,
      output: null,
      ttl: null,
    });
  });

  test("OpenRouter wrapper extracts prompt_tokens_details cache counts and leaves them undefined when absent", () => {
    const withDetails = parseLeadProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      model: "anthropic/claude-opus-5",
      choices: [{ message: { content: "Hi" } }],
      usage: {
        prompt_tokens: 1_000,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 750, cache_write_tokens: 150 },
      },
    })));
    expect(withDetails.ok).toBe(true);
    if (!withDetails.ok) throw new Error(withDetails.problem);
    expect(withDetails.answer.cacheReadTokens).toBe(750);
    expect(withDetails.answer.cacheWriteTokens).toBe(150);
    expect(withDetails.answer.uncachedInputTokens).toBe(100);
    expect(withDetails.answer.usageReported).toBe(true);

    const withoutDetails = parseLeadProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      model: "openai/gpt-5.2",
      choices: [{ message: { content: "Hi" } }],
      usage: { prompt_tokens: 500, completion_tokens: 20 },
    })));
    expect(withoutDetails.ok).toBe(true);
    if (!withoutDetails.ok) throw new Error(withoutDetails.problem);
    expect(withoutDetails.answer.cacheReadTokens).toBeUndefined();
    expect(withoutDetails.answer.cacheWriteTokens).toBeUndefined();
    expect(withoutDetails.answer.uncachedInputTokens).toBe(500);
  });
});

describe("leadCacheReport — 7-day hit rate, cold-later-steps, honest nulls, and >20pt baseline drop alert", () => {
  test("aggregates 7-day hit rate per path/provider/model, counts cold later steps, ignores NULL cache rows, and alerts strictly over 20 pts below first-week baseline", () => {
    const who = setupPrincipal();
    const shaA = leadPrefixSha({ contract: LEAD_CONTRACT, tools: LEAD_TOOL_SCHEMAS, directions: "" });
    const shaB = leadPrefixSha({ contract: LEAD_CONTRACT, tools: LEAD_TOOL_SCHEMAS, directions: "Always be brief." });
    expect(shaA).not.toBe(shaB);

    const day = (isoDay: string, hh = "10:00:00") => new Date(`${isoDay}T${hh}.000Z`);

    // First-week baseline for "direct" (2026-11-25 .. 2026-12-01): 80% hit rate (800 / 1000).
    const tBase1 = seedTurn(who, "anthropic-api", day("2026-11-25"));
    recordLeadStep(store, {
      replyId: tBase1, step: 1, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 800, cacheWrite: 100, uncachedIn: 100, output: 50, ttl: "5m", prefixSha: shaA, startedAt: day("2026-11-25"), ms: 400,
    });
    // Day inside first week (2026-11-28): no alert yet even if hit rate dips, because baseline week isn't finished.
    recordLeadStep(store, {
      replyId: tBase1, step: 2, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 800, cacheWrite: 100, uncachedIn: 100, output: 40, ttl: "5m", prefixSha: shaA, startedAt: day("2026-11-28"), ms: 300,
    });

    // Today (2026-12-09) — direct drops to 55% (550 / 1000) -> 25 pt drop (> 20 pts) -> ALERT!
    // Also includes one cold later step (step=2, cache_read=0).
    const tTodayDirect = seedTurn(who, "anthropic-api", day("2026-12-09"));
    recordLeadStep(store, {
      replyId: tTodayDirect, step: 1, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 550, cacheWrite: 350, uncachedIn: 100, output: 60, ttl: "5m", prefixSha: shaA, startedAt: day("2026-12-09", "09:00:00"), ms: 410,
    });
    recordLeadStep(store, {
      replyId: tTodayDirect, step: 2, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 0, cacheWrite: 900, uncachedIn: 100, output: 55, ttl: "5m", prefixSha: shaB, startedAt: day("2026-12-09", "09:00:05"), ms: 380,
    });
    // Today total for direct: cacheRead=550, totalIn=2000 => 27.5% hit rate (52.5 pt drop below 80% baseline).

    // First-week baseline for "subscription" (Codex: cache_write IS NULL): 80% (800 / 1000).
    // Today drops to EXACTLY 60% (600 / 1000) -> 20.0 pt drop (NOT > 20) -> NO alert!
    const tSubBase = seedTurn(who, "codex-subscription", day("2026-11-26"));
    recordLeadStep(store, {
      replyId: tSubBase, step: 1, path: "subscription", provider: "codex-subscription", model: "gpt-5.2", effort: "medium",
      cacheRead: 800, cacheWrite: null, uncachedIn: 200, output: 30, ttl: null, prefixSha: shaA, startedAt: day("2026-11-26"), ms: 500,
    });
    const tSubToday = seedTurn(who, "codex-subscription", day("2026-12-09"));
    recordLeadStep(store, {
      replyId: tSubToday, step: 1, path: "subscription", provider: "codex-subscription", model: "gpt-5.2", effort: "medium",
      cacheRead: 600, cacheWrite: null, uncachedIn: 400, output: 30, ttl: null, prefixSha: shaA, startedAt: day("2026-12-09", "10:00:00"), ms: 480,
    });
    // Unreported Grok step today (including step 2): cache_read IS NULL -> never counted as cold or 0% hit.
    const tGrok = seedTurn(who, "grok-subscription", day("2026-12-09"));
    recordLeadStep(store, {
      replyId: tGrok, step: 2, path: "subscription", provider: "grok-subscription", model: "default", effort: "medium",
      cacheRead: null, cacheWrite: null, uncachedIn: null, output: null, ttl: null, prefixSha: shaA, startedAt: day("2026-12-09", "11:00:00"), ms: 200,
    });

    const report = leadCacheReport(store, day("2026-12-09", "12:00:00"), 7);
    expect(report.totalSteps).toBe(4);
    expect(report.reportedSteps).toBe(3);
    expect(report.laterSteps).toBe(2);
    expect(report.coldLaterSteps).toBe(1);

    const directBucket = report.rows.find(r => r.path === "direct" && r.provider === "anthropic-api");
    expect(directBucket).toMatchObject({
      steps: 2,
      reportedSteps: 2,
      cacheRead: 550,
      cacheWrite: 1_250,
      totalInput: 2_000,
      coldLaterSteps: 1,
      laterSteps: 1,
      distinctPrefixes: 2,
    });
    expect(directBucket!.hitRate).toBeCloseTo(550 / 2_000, 6);

    const codexBucket = report.rows.find(r => r.provider === "codex-subscription");
    expect(codexBucket).toMatchObject({
      steps: 1,
      reportedSteps: 1,
      cacheRead: 600,
      cacheWrite: null,
      writeShare: null,
      totalInput: 1_000,
      coldLaterSteps: 0,
    });
    expect(codexBucket!.hitRate).toBeCloseTo(0.6, 6);

    const grokBucket = report.rows.find(r => r.provider === "grok-subscription");
    expect(grokBucket).toMatchObject({
      steps: 1,
      reportedSteps: 0,
      hitRate: null,
      writeShare: null,
      laterSteps: 1,
      laterReportedSteps: 0,
      coldLaterSteps: 0,
    });

    // Strictly >20 points: direct alerts (52.5pt drop), subscription does NOT alert (exact 20.0pt drop).
    expect(report.alerts).toHaveLength(1);
    expect(report.alerts[0]).toMatchObject({
      path: "direct",
      day: "2026-12-09",
      baselineFrom: "2026-11-25",
      baselineTo: "2026-12-01",
    });
    expect(report.alerts[0]!.dropPoints).toBeGreaterThan(20);

    const lines = formatLeadCacheLines(report);
    expect(lines[0]).toMatch(/Alert: direct prompt-cache hit rate dropped/);
    expect(lines.some(l => l.includes("grok-subscription") && l.includes("unreported"))).toBe(true);
  });

  test("toolroll lead cache CLI prints 7-day hit rate, cold later steps, and baseline drop alert in plain and --json modes", async () => {
    const dbFile = join(dir, "orders.db");
    const who = setupPrincipal();
    const sha = leadPrefixSha({ contract: LEAD_CONTRACT, tools: LEAD_TOOL_SCHEMAS, directions: "" });
    const tBase = seedTurn(who, "anthropic-api", new Date("2026-11-25T10:00:00.000Z"));
    recordLeadStep(store, {
      replyId: tBase, step: 1, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 900, cacheWrite: 50, uncachedIn: 50, output: 40, ttl: "5m", prefixSha: sha, startedAt: new Date("2026-11-25T10:00:00.000Z"), ms: 300,
    });
    const tToday = seedTurn(who, "anthropic-api", BASE_NOW);
    recordLeadStep(store, {
      replyId: tToday, step: 1, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 500, cacheWrite: 400, uncachedIn: 100, output: 40, ttl: "5m", prefixSha: sha, startedAt: BASE_NOW, ms: 320,
    });
    recordLeadStep(store, {
      replyId: tToday, step: 2, path: "direct", provider: "anthropic-api", model: "claude-opus-5", effort: null,
      cacheRead: 0, cacheWrite: 900, uncachedIn: 100, output: 30, ttl: "5m", prefixSha: sha, startedAt: BASE_NOW, ms: 350,
    });

    const plainLines: string[] = [];
    const plainCode = await runOperate("lead", ["cache"], line => plainLines.push(line), { databaseFile: dbFile, now: BASE_NOW });
    expect(plainCode).toBe(0);
    const plain = plainLines.join("\n");
    expect(plain).toContain("Alert: direct prompt-cache hit rate dropped");
    expect(plain).toContain("direct · anthropic-api · claude-opus-5");
    expect(plain).toContain("1/1 cold later steps");

    const jsonLines: string[] = [];
    const jsonCode = await runOperate("lead", ["cache", "--json"], line => jsonLines.push(line), { databaseFile: dbFile, now: BASE_NOW });
    expect(jsonCode).toBe(0);
    const parsed = JSON.parse(jsonLines.join("\n")) as {
      ok: boolean;
      command: string;
      totalSteps: number;
      coldLaterSteps: number;
      rows: unknown[];
      alerts: { path: string; dropPoints: number }[];
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.command).toBe("lead cache");
    expect(parsed.totalSteps).toBe(2);
    expect(parsed.coldLaterSteps).toBe(1);
    expect(parsed.alerts).toHaveLength(1);
    expect(parsed.alerts[0]!.path).toBe("direct");

    const badLines: string[] = [];
    expect(await runOperate("lead", ["cache", "--days", "0"], line => badLines.push(line), { databaseFile: dbFile, now: BASE_NOW })).toBe(2);
  });
});

describe("lead_step ledger isolation (never touches or delays a reply)", () => {
  const directConfig: ChatConfig = {
    provider: "anthropic-api",
    model: "claude-opus-5",
    priceInMicrousd: 15,
    priceOutMicrousd: 75,
    dailyTurns: 50,
    weeklyCeilingMicrousd: 200_000_000,
    updatedAt: BASE_NOW.toISOString(),
    updatedBy: "alex",
  };
  const directKey = "sk-ant-test-key-0123456789abcdef";

  test("the reply resolves before a slow synchronous ledger insert starts or finishes", async () => {
    const who = setupPrincipal();
    const session = openSession(who, credentialKeyOf("anthropic-api", directKey), 200_000_000, BASE_NOW);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;
    const events: string[] = [];
    (store.handle as unknown as DatabaseSync).function("slow_ledger_insert", () => {
      events.push("insert started");
      // A real synchronous SQLite stall, not an asynchronous mock of its API.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      events.push("insert finished");
      return 0;
    });
    store.handle.exec(`CREATE TRIGGER slow_lead_step BEFORE INSERT ON lead_step
      BEGIN SELECT slow_ledger_insert(); END;`);
    try {
      const out = await runLeadTurn({
        store, who, session, thread, config: directConfig, key: directKey,
        message: "status?", clock: () => BASE_NOW,
        fetcher: (async () => directAnswer([{ type: "text", text: "Ready." }], {
          input_tokens: 100, output_tokens: 15,
        })) as typeof fetch,
      });
      events.push("reply resolved");
      expect(out).toMatchObject({ ok: true, reply: "Ready." });
      expect(events).toEqual(["reply resolved"]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(events).toEqual(["reply resolved", "insert started", "insert finished"]);
    } finally {
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  });

  test.each(["next turn", "store close"])("records lead_step only AFTER step and reply settlement have committed, on %s", async when => {
    const who = setupPrincipal();
    const session = openSession(who, credentialKeyOf("anthropic-api", directKey), 200_000_000, BASE_NOW);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;

    // Enforce at the SQLite layer that both chat_turn (step) and mate_turn (reply) are settled before lead_step inserts.
    store.handle.exec(`
      CREATE TRIGGER assert_settled_before_lead_step
      BEFORE INSERT ON lead_step
      BEGIN
        SELECT CASE
          WHEN (SELECT state FROM mate_turn WHERE id = NEW.reply_id) NOT IN ('answered', 'failed')
          THEN RAISE(ABORT, 'mate_turn not settled before lead_step insert')
        END;
        SELECT CASE
          WHEN EXISTS (SELECT 1 FROM chat_turn WHERE mate_turn = NEW.reply_id AND state NOT IN ('answered', 'failed'))
          THEN RAISE(ABORT, 'chat_turn not settled before lead_step insert')
        END;
      END;
    `);

    const fetcher = (async () => directAnswer([{ type: "text", text: "All clear." }], {
      input_tokens: 100,
      cache_creation_input_tokens: 500,
      cache_read_input_tokens: 0,
      output_tokens: 20,
    })) as unknown as typeof fetch;

    const out = await runLeadTurn({
      store,
      who,
      session,
      thread,
      config: directConfig,
      key: directKey,
      message: "status?",
      fetcher,
      clock: () => BASE_NOW,
    });
    expect(out).toMatchObject({ ok: true, reply: "All clear." });
    if (!out.ok || out.replayed) throw new Error("expected answered turn");
    if (when === "store close") {
      store.close();
      store = openStore(join(dir, "orders.db"));
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    // The trigger allowed the insert ONLY because settlement committed first.
    expect(listLeadSteps(store, out.turn)).toHaveLength(1);
  });

  test("a failing lead_step write is swallowed and logged without losing the reply or leaving settlement unfinished", async () => {
    const who = setupPrincipal();
    const session = openSession(who, credentialKeyOf("anthropic-api", directKey), 200_000_000, BASE_NOW);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;

    store.handle.exec(`
      CREATE TRIGGER fail_lead_step_insert
      BEFORE INSERT ON lead_step
      BEGIN
        SELECT RAISE(ABORT, 'simulated disk full on lead_step');
      END;
    `);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetcher = (async () => directAnswer([{ type: "text", text: "Saved despite telemetry failure." }], {
        input_tokens: 100,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 0,
        output_tokens: 15,
      })) as unknown as typeof fetch;

      const out = await runLeadTurn({
        store,
        who,
        session,
        thread,
        config: directConfig,
        key: directKey,
        message: "status?",
        fetcher,
        clock: () => BASE_NOW,
      });
      expect(out).toMatchObject({ ok: true, reply: "Saved despite telemetry failure." });
      if (!out.ok || out.replayed) throw new Error("expected answered turn");
      expect(store.getLeadTurn(out.turn)?.state).toBe("answered");
      const stepRow = store.handle.prepare("SELECT state FROM chat_turn WHERE mate_turn = ?").get(out.turn) as { state: string } | undefined;
      expect(stepRow?.state).toBe("answered");
      expect(store.listLeadMessages(thread.id, 10).some(m => m.role === "assistant" && m.text === "Saved despite telemetry failure.")).toBe(true);
      expect(listLeadSteps(store, out.turn)).toHaveLength(0);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test("a write-locked SQLite database during lead_step flush does not busy-wait or delay the reply", async () => {
    const dbFile = join(dir, "orders.db");
    const who = setupPrincipal();
    const session = openSession(who, credentialKeyOf("anthropic-api", directKey), 200_000_000, BASE_NOW);
    const thread = store.openLeadThread(who.name, who.ceilingDigest, BASE_NOW).thread;

    const locker = new DatabaseSync(dbFile);
    let lockedAt: number | undefined;
    const db = store.handle;
    const exec = db.exec.bind(db), prepare = db.prepare.bind(db);
    const timeout = () => prepare("PRAGMA busy_timeout").get()?.["timeout"];
    const original = timeout();
    const waits: unknown[] = [];
    // Observe SQLite at the actual attempts. Both failures are swallowed by design.
    const begin = vi.spyOn(db, "exec").mockImplementation(sql => {
      if (lockedAt !== undefined && sql === "BEGIN IMMEDIATE") waits.push(timeout());
      exec(sql);
    });
    const insert = vi.spyOn(db, "prepare").mockImplementation(sql => {
      const statement = prepare(sql);
      if (lockedAt === undefined || !/INSERT INTO lead_step\b/i.test(sql)) return statement;
      return { ...statement, run: (...params) => {
        waits.push(timeout());
        return statement.run(...params);
      } };
    });
    const origFinalize = store.finalizeLeadTurn.bind(store);
    const spy = vi.spyOn(store, "finalizeLeadTurn").mockImplementation((...args) => {
      const result = origFinalize(...args);
      if (result && lockedAt === undefined) {
        // Hold a real SQLite write lock right after reply settlement commits, before best-effort lead_step flush.
        locker.exec("BEGIN IMMEDIATE");
        lockedAt = performance.now();
      }
      return result;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fetcher = (async () => directAnswer([{ type: "text", text: "Fast reply under lock." }], {
        input_tokens: 100,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 0,
        output_tokens: 15,
      })) as unknown as typeof fetch;

      const out = await runLeadTurn({
        store,
        who,
        session,
        thread,
        config: directConfig,
        key: directKey,
        message: "status?",
        fetcher,
        clock: () => BASE_NOW,
      });
      const returnedAt = performance.now();
      if (lockedAt === undefined || !out.ok || out.replayed) throw new Error("expected a new answer under lock");
      expect(out).toMatchObject({ ok: true, reply: "Fast reply under lock." });
      expect(returnedAt - lockedAt).toBeLessThan(1_000);
      expect(waits).toEqual([0]);
      expect(original).toBeGreaterThan(0);
      expect(timeout()).toBe(original);
      expect(locker.prepare("SELECT text FROM lead_message WHERE turn = ? AND role = 'assistant'").get(out.turn)?.["text"]).toBe(out.reply);
      expect(warn).not.toHaveBeenCalled();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(waits).toEqual([0, 0]);
      expect(timeout()).toBe(original);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`skipped lead_step telemetry (reply ${out.turn},`));
    } finally {
      begin.mockRestore();
      insert.mockRestore();
      spy.mockRestore();
      warn.mockRestore();
      if (lockedAt !== undefined) {
        try { locker.exec("ROLLBACK"); } catch { /* already closed */ }
      }
      locker.close();
    }
  });
});
