import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { astra, leadModels } from "../test/lead-effort.js";
import { deterministicJson } from "./canonical-json.js";
import { run } from "./exec.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import {
  composeSubscriptionFollowUpMessage,
  composeSubscriptionLeadParts,
  composeSubscriptionLeadPrompt,
  createSubscriptionLeadSession,
  parseSubscriptionLeadAnswer,
  subscriptionLeadSessionOutputSchema,
  subscriptionSessionCapability,
  GEMINI_LEAD_POLICY,
  LEAD_NATIVE_TOOLS_OFF,
  performSubscriptionLeadRequest,
  type SubscriptionLeadRequest,
} from "./subscription-chat.js";

const TOOLS = [{ name: "recap", description: "summarize", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] as const;

const request = (provider: SubscriptionLeadRequest["provider"]): SubscriptionLeadRequest => ({
  provider,
  model: "default",
  system: "SYSTEM-CANARY",
  dataDocument: "DATA-CANARY",
  history: [{ role: "operator", text: "hello" }],
  tools: TOOLS,
  timeoutMs: 12_345,
});

describe("subscription chat's isolated harness adapter", () => {
  test.each(["claude-subscription", "codex-subscription"] as const)("%s rejects failed or incomplete turns even with a valid tool proposal", async provider => {
    const answer = { text: "Synthetic proposal", calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }] };
    const message = { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } };
    const cases = provider === "claude-subscription"
      ? [
          { type: "result", subtype: "error_max_turns", is_error: true, structured_output: answer },
          { type: "result", subtype: "success", is_error: true, structured_output: answer },
          { structured_output: answer },
        ].map(value => JSON.stringify(value))
      : [
          [message, { type: "turn.failed", error: { message: "Synthetic network failure" } }],
          [message],
          [message, { type: "turn.completed" }, { type: "turn.failed" }],
          [null, message, { type: "turn.completed" }],
        ].map(events => events.map(value => JSON.stringify(value)).join("\n"));
    for (const stdout of cases) {
      const result = await performSubscriptionLeadRequest(request(provider), async () => ({ code: 0, stdout, stderr: "", timedOut: false, notFound: false }));
      expect(result).toMatchObject({ ok: false, problem: "malformed-reply" });
    }
  });

  test("only the provider's own authentication error asks the person to sign in", async () => {
    const run = (result: string, extra = {}) => performSubscriptionLeadRequest(request("claude-subscription"), async () => ({
      code: 1, stdout: JSON.stringify({ type: "result", is_error: true, result, ...extra }), stderr: "", timedOut: false, notFound: false,
    }));
    expect(await run("Not logged in. Please run /login")).toEqual({ ok: false, problem: "sign-in" });
    expect(await run("Not logged in.", { parent_tool_use_id: "child" })).toEqual({ ok: false, problem: "status-1" });
    expect(await run("The login test failed.")).toEqual({ ok: false, problem: "status-1" });
  });

  test("the prompt gives the harness no ambient-state authority", () => {
    const prompt = composeSubscriptionLeadPrompt(request("codex-subscription"));
    expect(prompt).toContain("Do not use any harness tools or inspect the computer");
    expect(prompt).toContain("SYSTEM-CANARY");
    expect(prompt).toContain("DATA-CANARY");
    expect(prompt).toContain('"name":"recap"');
    // Per-step resource stamp rides in userMessage without mutating the static cached systemPrompt.
    const withoutStamp = composeSubscriptionLeadParts(request("claude-subscription"));
    const withStamp = composeSubscriptionLeadParts({ ...request("claude-subscription"), stepBudget: "[Step 2/8 · 205s left]" });
    expect(withStamp.systemPrompt).toBe(withoutStamp.systemPrompt);
    expect(withStamp.userMessage).toContain("[Step 2/8 · 205s left]");
  });

  test("deterministic serialization: tool schemas and CONVERSATION JSON sort object keys", () => {
    const toolA = { name: "z_tool", description: "z", inputSchema: { type: "object", required: ["a"], properties: { z: { type: "string" }, a: { type: "number" } } } };
    const toolB = { name: "z_tool", description: "z", inputSchema: { properties: { a: { type: "number" }, z: { type: "string" } }, required: ["a"], type: "object" } };
    const partsA = composeSubscriptionLeadParts({
      ...request("claude-subscription"),
      tools: [toolA],
      history: [{ role: "operator", text: "hi" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "z_tool", args: { b: 2, a: 1 } }] }],
    });
    const partsB = composeSubscriptionLeadParts({
      ...request("claude-subscription"),
      tools: [toolB],
      history: [{ role: "operator", text: "hi" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "z_tool", args: { a: 1, b: 2 } }] }],
    });
    expect(partsA.systemPrompt).toBe(partsB.systemPrompt);
    expect(partsA.userMessage).toBe(partsB.userMessage);
    expect(partsA.systemPrompt).toContain('"properties":{"a":{"type":"number"},"z":{"type":"string"}}');
    expect(partsA.userMessage).toContain('"args":{"a":1,"b":2}');
  });

  test("strict output accepts bounded calls and refuses smuggled or duplicate fields", () => {
    const valid = parseSubscriptionLeadAnswer(JSON.stringify({
      text: "Let me recap.",
      calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }],
    }), { tokensIn: 11, tokensOut: 7 });
    expect(valid).toMatchObject({ ok: true, answer: { text: "Let me recap.", tokensIn: 11, tokensOut: 7, reportedCostMicrousd: null } });
    if (valid.ok) expect(valid.answer.calls).toEqual([{ id: "c1", name: "recap", args: {} }]);
    expect(parseSubscriptionLeadAnswer('{"text":"a","text":"b","calls":[]}')).toMatchObject({ ok: false, problem: "duplicate-key" });
    expect(parseSubscriptionLeadAnswer('{"text":"a","calls":[],"extra":true}')).toMatchObject({ ok: false, problem: "wrong-shape" });
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "a", calls: [{ id: "c", name: "recap", argumentsJson: "[]" }] }))).toMatchObject({ ok: true, answer: { calls: [{ refusal: expect.any(String), args: {} }] } });
    const page = (name: string, length: number) => ({ id: name, name, argumentsJson: JSON.stringify({ body: "a".repeat(length) }) });
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "", calls: [
      page("page_create", 8901), page("page_write", 8901), page("page_edit", 8901), page("show_control", 8901),
    ] }))).toMatchObject({ ok: true, answer: { calls: [
      { args: { body: "a".repeat(8901) } }, { args: { body: "a".repeat(8901) } },
      { refusal: expect.stringContaining("8 KB"), args: {} }, { refusal: expect.stringContaining("8 KB"), args: {} },
    ] } });
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "", calls: [page("page_create", 33000)] })))
      .toMatchObject({ ok: true, answer: { calls: [{ refusal: expect.stringMatching(/32 KB.*page_edit/), args: {} }] } });
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "", calls: [page("page_create", 65536), page("page_write", 100)] })))
      .toMatchObject({ ok: true, answer: { calls: [{ refusal: expect.stringMatching(/32 KB.*page_edit/), args: {} }, { name: "page_write" }] } });
    const bad = { id: "bad", name: "use_tool", argumentsJson: '{"name":"page_write","input":' + page("page_write", 12000).argumentsJson + ',"input":{}}' };
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "", calls: [bad] })))
      .toMatchObject({ ok: true, answer: { calls: [{ refusal: expect.stringContaining("malformed"), args: {} }] } });
  });

  test("two full Page calls and full text fit through both JSON layers up to the exact envelope boundary", () => {
    const calls = ["page_create", "page_write"].map((name, index) => {
      const id = "p" + index, args = { body: "" };
      const room = 32768 - Buffer.byteLength(JSON.stringify({ id, name, args }));
      args.body = "\\".repeat(Math.floor(room / 2)) + "a".repeat(room % 2);
      expect(Buffer.byteLength(JSON.stringify({ id, name, args }))).toBe(32768);
      return { id, name, argumentsJson: JSON.stringify(args) };
    });
    const output = JSON.stringify({ text: "\u0001".repeat(8192), calls });
    const overhead = JSON.stringify({ text: "", calls: Array(4).fill({ id: "", name: "", argumentsJson: "" }) }).length;
    const edge = output.padEnd(2 * 65536 + 6 * 8192 + overhead);
    expect(parseSubscriptionLeadAnswer(edge)).toMatchObject({ ok: true, answer: { calls: calls.map(call => ({
      name: call.name, args: JSON.parse(call.argumentsJson),
    })) } });
    expect(parseSubscriptionLeadAnswer(edge + " ")).toEqual({ ok: false, problem: "over-size" });
    const extra = { id: "next", name: "recap", argumentsJson: "{}" };
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "", calls: [...calls, extra] }))).toMatchObject({
      ok: true, answer: { calls: [{ name: "page_create" }, { name: "page_write" }, { refusal: expect.stringContaining("together") }] },
    });
  });

  test("Codex runs ephemerally in a deleted empty directory with tools, web, apps, rules, and credential env disabled", async () => {
    let seen: { file: string; args: readonly string[]; cwd: string; omitEnv: readonly string[]; timeoutMs: number | undefined } | null = null;
    const result = await performSubscriptionLeadRequest(request("codex-subscription"), async (file, args, options) => {
      seen = { file, args, cwd: options?.cwd ?? "", omitEnv: options?.omitEnv ?? [], timeoutMs: options?.timeoutMs };
      expect(options?.stdin).toContain("SYSTEM-CANARY");
      expect(args).not.toContain(options?.stdin);
      expect(args.at(-1)).toBe("-");
      const answer = JSON.stringify({ text: "All quiet.", calls: [] });
      return {
        code: 0,
        stdout: [
          JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } }),
          JSON.stringify({ type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4 } }),
        ].join("\n"),
        stderr: "",
        timedOut: false,
        notFound: false,
      };
    });
    expect(result).toMatchObject({ ok: true, answer: { text: "All quiet.", tokensIn: 12, tokensOut: 4 } });
    expect(seen).not.toBeNull();
    const call = seen!;
    expect(call.file).toBe("codex");
    expect(call.args).toEqual(expect.arrayContaining(["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules", "read-only", 'web_search="disabled"', "features.shell_tool=false", "features.multi_agent=false", "apps._default.enabled=false"]));
    expect(call.args).not.toContain("--model");
    expect(call.omitEnv).toEqual(ALL_CREDENTIAL_ENV);
    expect(call.timeoutMs).toBe(12_345);
    expect(existsSync(call.cwd)).toBe(false);
  });

  test("Claude streams the reply while it is written; the closing result stays the answer", async () => {
    const seen: string[] = [];
    const stdout = [
      { type: "system", subtype: "init" },
      { type: "stream_event", event: { type: "content_block_start", content_block: { type: "tool_use", name: "StructuredOutput", input: {} } } },
      ...['{"text": "Rea', 'dy \\"now\\"', '.\\nDone", "calls": []}'].map(partial => ({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: partial } } })),
      { usage: { input_tokens: 8, output_tokens: 2 }, type: "result", subtype: "success", is_error: false, structured_output: { text: 'Ready "now".\nDone', calls: [] } },
    ].map(line => JSON.stringify(line)).join("\n") + "\n";
    const result = await performSubscriptionLeadRequest({ ...request("claude-subscription"), onText: text => seen.push(text) }, async (_file, args, options) => {
      expect(args).toEqual(expect.arrayContaining(["--output-format", "stream-json", "--verbose", "--include-partial-messages", "--safe-mode", "--tools", ""]));
      for (let at = 0; at < stdout.length; at += 23) options?.onStdout?.(stdout.slice(at, at + 23));
      return { code: 0, stdout, stderr: "", timedOut: false, notFound: false };
    });
    expect(seen).toEqual(["Rea", 'Ready "now"', 'Ready "now".\nDone']);
    expect(result).toMatchObject({ ok: true, answer: { text: 'Ready "now".\nDone', tokensIn: 8, tokensOut: 2 } });
    // Without a watcher, and for Codex, the buffered run is unchanged.
    await performSubscriptionLeadRequest(request("claude-subscription"), async (_file, args, options) => {
      expect(args).toEqual(expect.arrayContaining(["--output-format", "json"]));
      expect(options?.onStdout).toBeUndefined();
      return { code: 0, stdout: "{}", stderr: "", timedOut: false, notFound: false };
    });
    await performSubscriptionLeadRequest({ ...request("codex-subscription"), onText: () => undefined }, async (_file, args, options) => {
      expect(args).not.toContain("stream-json");
      expect(options?.onStdout).toBeUndefined();
      return { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
    });
  });

  // v140 (docs/plans/evals-nightly.md B1): only the harness's own events report the model, its turns, its cost and its
  // cache use; the answer's text never does, and anything it didn't report stays null (never 0). v141 (Codex round 1
  // #4): how it was billed comes from its own init (a key source of "none" with no plan windows is a key), and a
  // request whose events didn't say is null (unknown money), never the plan.
  const answerText = { text: "claude-opus-9 answered this", calls: [] };
  const cachedUsage = { input_tokens: 8, cache_read_input_tokens: 300, cache_creation_input_tokens: 40, output_tokens: 2 };
  const claudeResult = (extra: Record<string, unknown>) => ({ type: "result", subtype: "success", is_error: false, structured_output: answerText, ...extra });
  const streamed = (...events: Record<string, unknown>[]) => events.map(line => JSON.stringify(line)).join("\n") + "\n";
  test.each([
    ["streamed: the init's model, the result's turns, cost and cache", true,
      streamed({ type: "system", subtype: "init", model: "claude-sonnet-4-5-20250929", apiKeySource: "none" },
        claudeResult({ num_turns: 2, total_cost_usd: 0.0123, usage: cachedUsage, modelUsage: { "claude-haiku-4-5": {} } })),
      { modelReported: "claude-sonnet-4-5-20250929", providerTurns: 2, reportedCostUsd: 0.0123, tokensIn: 348, cacheReadTokens: 300, cacheWriteTokens: 40, billingReported: "api-key" }],
    ["streamed: inits that disagree leave the model unknown, never chosen", true,
      streamed({ type: "system", subtype: "init", model: "claude-sonnet-4-5" }, { type: "system", subtype: "init", model: "claude-opus-4-1" },
        claudeResult({ num_turns: 1, usage: cachedUsage, modelUsage: { "claude-sonnet-4-5": {} } })),
      { modelReported: null, providerTurns: 1, reportedCostUsd: null, tokensIn: 348, cacheReadTokens: 300, cacheWriteTokens: 40, billingReported: null }],
    ["streamed: a subagent's init is not the session's", true,
      streamed({ type: "system", subtype: "init", model: "claude-opus-4-1", parent_tool_use_id: "toolu_1" },
        claudeResult({ usage: { input_tokens: 8, output_tokens: 2 } })),
      { modelReported: null, providerTurns: null, reportedCostUsd: null, tokensIn: 8 }],
    ["buffered: the result's one modelUsage model", false,
      JSON.stringify(claudeResult({ num_turns: 1, total_cost_usd: 0.004, usage: cachedUsage, modelUsage: { "claude-sonnet-4-5-20250929": { inputTokens: 8 } } })),
      { modelReported: "claude-sonnet-4-5-20250929", providerTurns: 1, reportedCostUsd: 0.004, tokensIn: 348, cacheReadTokens: 300, cacheWriteTokens: 40, billingReported: null }],
    ["buffered: several modelUsage models name no one model; malformed counts are unknown", false,
      JSON.stringify(claudeResult({ num_turns: -1, total_cost_usd: "0.01", usage: { input_tokens: 8, output_tokens: 2 }, modelUsage: { "claude-sonnet-4-5": {}, "claude-haiku-4-5": {} } })),
      { modelReported: null, providerTurns: null, reportedCostUsd: null, tokensIn: 8 }],
  ] as const)("Claude keeps what its own result reported — %s", async (_name, watch, stdout, expected) => {
    const result = await performSubscriptionLeadRequest({ ...request("claude-subscription"), ...(watch ? { onText: () => undefined } : {}) },
      async () => ({ code: 0, stdout, stderr: "", timedOut: false, notFound: false }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.answer).toMatchObject(expected);
    // API money stays apart: a subscription's reported cost is never the API charge.
    expect(result.answer.reportedCostMicrousd).toBeNull();
    if (!("cacheReadTokens" in expected)) expect(result.answer.cacheReadTokens).toBeUndefined();
  });

  test("Codex keeps its cache reads (its input already counts them) and reports no model, turns or cost", async () => {
    const result = await performSubscriptionLeadRequest(request("codex-subscription"), async () => ({
      code: 0,
      stdout: [
        JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ text: "All quiet.", calls: [] }) } }),
        JSON.stringify({ type: "turn.completed", usage: { input_tokens: 120, cached_input_tokens: 100, output_tokens: 4 } }),
      ].join("\n"),
      stderr: "", timedOut: false, notFound: false,
    }));
    expect(result).toMatchObject({ ok: true, answer: { tokensIn: 120, cacheReadTokens: 100, modelReported: null, providerTurns: null, reportedCostUsd: null, reportedCostMicrousd: null } });
    if (result.ok) expect(result.answer.cacheWriteTokens).toBeUndefined();
  });

  test("Claude runs in safe print mode with a static --system-prompt-file, deterministic empty cwd, effort, and empty tool/MCP surface", async () => {
    const calls: { args: readonly string[]; cwd: string; stdin: string; env: Record<string, string> | undefined }[] = [];
    const okReply = () => ({
      code: 0,
      stdout: JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "Ready.", calls: [] }, usage: { input_tokens: 8, output_tokens: 2 } }),
      stderr: "",
      timedOut: false,
      notFound: false,
    });
    const extraTool = { name: "propose_flow", description: "draft a flow", inputSchema: { type: "object", properties: {}, additionalProperties: false } };
    const step1 = await performSubscriptionLeadRequest({ ...request("claude-subscription"), coreToolsCount: 1 }, async (_file, args, options) => {
      calls.push({ args, cwd: options?.cwd ?? "", stdin: options?.stdin ?? "", env: options?.env });
      return okReply();
    });
    const step2 = await performSubscriptionLeadRequest(
      { ...request("claude-subscription"), tools: [...TOOLS, extraTool], coreToolsCount: 1, effort: "low", cacheTtl: "5m" },
      async (_file, args, options) => {
        calls.push({ args, cwd: options?.cwd ?? "", stdin: options?.stdin ?? "", env: options?.env });
        return okReply();
      },
    );
    expect(step1).toMatchObject({ ok: true, answer: { text: "Ready.", tokensIn: 8, tokensOut: 2 } });
    expect(step2).toMatchObject({ ok: true, answer: { text: "Ready.", tokensIn: 8, tokensOut: 2 } });

    const [first, second] = calls as [typeof calls[number], typeof calls[number]];
    // Fixed empty working directory: identical across calls, exists, and contains no files or repo metadata.
    expect(first.cwd).toBe(second.cwd);
    expect(existsSync(first.cwd)).toBe(true);
    expect(readdirSync(first.cwd)).toEqual([]);
    expect(first.cwd).toContain("lead-cwd");

    // Static --system-prompt-file: sha256-keyed, identical across steps even when found tools arrive on step 2.
    const file1 = first.args[first.args.indexOf("--system-prompt-file") + 1]!;
    const file2 = second.args[second.args.indexOf("--system-prompt-file") + 1]!;
    expect(file1).toBe(file2);
    expect(existsSync(file1)).toBe(true);
    const systemPromptText = readFileSync(file1, "utf8");
    expect(systemPromptText).toContain("SYSTEM-CANARY");
    expect(systemPromptText).toContain('"name":"recap"');
    expect(systemPromptText).not.toContain("DATA-CANARY");
    expect(systemPromptText).not.toContain("propose_flow");

    // User stdin carries only DATA + conversation (+ found tools), never the static contract.
    expect(first.stdin).toContain("DATA-CANARY");
    expect(first.stdin).not.toContain("SYSTEM-CANARY");
    expect(second.stdin).toContain("ADDITIONAL HOST TOOLS:");
    expect(second.stdin).toContain('"name":"propose_flow"');

    // Flags: safe mode, empty tools/MCP, exclude dynamic system prompt sections, and per-turn effort + optional 5m TTL.
    expect(first.args).toEqual(expect.arrayContaining([
      "-p", "--exclude-dynamic-system-prompt-sections", "--safe-mode", "--no-session-persistence",
      "--tools", "", "--permission-mode", "dontAsk", "--strict-mcp-config", '{"mcpServers":{}}', "--effort", "medium",
    ]));
    expect(second.args).toEqual(expect.arrayContaining(["--effort", "low"]));
    expect(first.env).toBeUndefined();
    expect(second.env).toEqual({ CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" });

    // composeSubscriptionLeadParts cleanly separates static systemPrompt from dynamic userMessage.
    const parts = composeSubscriptionLeadParts({ ...request("claude-subscription"), tools: [...TOOLS, extraTool], coreToolsCount: 1 });
    expect(parts.systemPrompt).toContain('"name":"recap"');
    expect(parts.systemPrompt).not.toContain('"name":"propose_flow"');
    expect(parts.userMessage).toContain('"name":"propose_flow"');
  });

  test.skipIf(process.platform === "win32")("the turn's abort ends the harness and everything it started, and the run reads timed out", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-sub-abort-"));
    try {
      const pids = join(dir, "pids");
      const controller = new AbortController();
      let spawned!: () => void;
      const started = new Promise<void>(resolve => { spawned = resolve; });
      // A stand-in harness: it starts a grandchild, records both pids, then never answers.
      const pending = performSubscriptionLeadRequest({ ...request("claude-subscription"), timeoutMs: 600_000, signal: controller.signal }, (_file, _args, options) => {
        expect(options?.signal).toBe(controller.signal);
        return run("/bin/sh", ["-c", `sleep 600 & echo "$$ $!" > "${pids}"; echo ready; wait`], { ...options, onStdout: () => spawned() });
      });
      await started;
      const [shell, grandchild] = readFileSync(pids, "utf8").trim().split(" ").map(Number);
      controller.abort();
      // It had written (its "ready" line) before the abort: a timeout with output, not a silent one (v158).
      expect(await pending).toEqual({ ok: false, problem: "timeout", quiet: false });
      const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
      expect(alive(shell!)).toBe(false);
      // The grandchild was in the killed group; its exit is reaped by init, so give the OS a bounded moment to show it.
      for (let tries = 0; tries < 100 && alive(grandchild!); tries++) await new Promise(resolve => setTimeout(resolve, 20));
      expect(alive(grandchild!)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("lead parity: every harness gets the same host tools and none of its own", () => {
  type Seen = { file: string; args: readonly string[]; cwd: string; prompt: string; policy: string | null };
  const reply = (provider: SubscriptionLeadRequest["provider"]) => {
    const answer = JSON.stringify({ text: "Ready.", calls: [] });
    return provider === "codex-subscription"
      ? [JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: answer } }), JSON.stringify({ type: "turn.completed", usage: {} })].join("\n")
      : provider === "claude-subscription"
        ? JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "Ready.", calls: [] } })
        : JSON.stringify({ response: answer });
  };
  const launch = async (provider: SubscriptionLeadRequest["provider"], agy: string | null = null): Promise<Seen> => {
    let seen: Seen | null = null;
    const result = await performSubscriptionLeadRequest(request(provider), async (file, args, options) => {
      const policyAt = args.indexOf("--admin-policy"), systemAt = args.indexOf("--system-prompt-file");
      const system = systemAt < 0 ? "" : readFileSync(args[systemAt + 1]!, "utf8");
      seen = { file, args, cwd: options?.cwd ?? "", prompt: `${system}${options?.stdin ?? ""}${args.join(" ")}`, policy: policyAt < 0 ? null : readFileSync(args[policyAt + 1]!, "utf8") };
      return { code: 0, stdout: reply(provider), stderr: "", timedOut: false, notFound: false };
    }, binary => (binary === "agy" ? agy : null));
    expect(result).toMatchObject({ ok: true, answer: { text: "Ready." } });
    return seen!;
  };

  test.each([
    ["claude-subscription", null],
    ["codex-subscription", null],
    ["gemini-subscription", null],
    ["gemini-subscription", "/opt/agy"],
    ["grok-subscription", null],
  ] as const)("%s (agy: %s) is offered exactly the lead's host tools", async (provider, agy) => {
    const seen = await launch(provider, agy);
    expect(seen.prompt).toContain(`AVAILABLE HOST TOOLS:\n${deterministicJson(TOOLS)}`);
    expect(seen.prompt).toContain("Do not use any harness tools or inspect the computer");
    expect(seen.cwd).not.toBe("");
  });

  test("each harness renders its own tools-off switches from the one shared table", async () => {
    const claude = await launch("claude-subscription");
    expect(claude.args).toEqual(expect.arrayContaining([...LEAD_NATIVE_TOOLS_OFF.claude]));
    expect(claude.args.join(" ")).toContain('--tools  --permission-mode dontAsk');
    const codex = await launch("codex-subscription");
    expect(codex.args).toEqual(expect.arrayContaining([...LEAD_NATIVE_TOOLS_OFF.codex, "--sandbox", "read-only", "--ignore-user-config", "--ignore-rules"]));
    expect(codex.args).toEqual(expect.arrayContaining(["features.plugins=false", "features.hooks=false", "features.shell_tool=false"]));
    const grok = await launch("grok-subscription");
    expect(grok.file).toBe("grok");
    expect(grok.args).toEqual(expect.arrayContaining(["--deny", "*", "--no-subagents", "--disable-web-search", "--no-memory"]));
    const agy = await launch("gemini-subscription", "/opt/agy");
    expect(agy.file).toBe("/opt/agy");
    expect(agy.args).toContain("--sandbox");
  });

  test("the Gemini CLI lead runs under an admin policy that denies every tool, with no MCP server or extension", async () => {
    const gemini = await launch("gemini-subscription");
    expect(gemini.file).toBe("gemini");
    expect(gemini.args).toEqual(expect.arrayContaining(["--allowed-mcp-server-names", "standing-orders-none", "--extensions", "none"]));
    expect(gemini.policy).toBe(GEMINI_LEAD_POLICY);
    expect(GEMINI_LEAD_POLICY).toMatch(/toolName = "\*"\ndecision = "deny"\npriority = 999/);
    // No mcpName: the rule covers MCP tools too. The policy file goes with the scratch folder.
    expect(GEMINI_LEAD_POLICY).not.toContain("mcpName");
    expect(existsSync(gemini.cwd)).toBe(false);
  });
});

describe("warm per-reply subscription Lead sessions (Wave 3 #1)", () => {
  test("capability check picks live session per provider and falls back to per-step where unsupported", () => {
    expect(subscriptionSessionCapability("claude-subscription")).toEqual({ kind: "claude-stream-json" });
    expect(subscriptionSessionCapability("codex-subscription")).toEqual({ kind: "codex-resume-thread" });
    expect(subscriptionSessionCapability("grok-subscription")).toEqual({ kind: "per-step" });
    expect(subscriptionSessionCapability("gemini-subscription", () => null)).toEqual({ kind: "per-step" });
    expect(subscriptionSessionCapability("gemini-subscription", b => (b === "agy" ? "/opt/agy" : null), () => "Usage: agy --conversation <id>")).toEqual({
      kind: "agy-conversation",
      binary: "/opt/agy",
    });
    expect(subscriptionSessionCapability("gemini-subscription", b => (b === "agy" ? "/opt/agy" : null), () => "Usage: agy -p <prompt>")).toEqual({
      kind: "per-step",
    });
  });

  test("Claude live session spawns ONE stream-json process for multi-step replies, sends incremental frames, records cache hits, and closes cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-claude-live-"));
    try {
      const mockScript = join(dir, "mock-claude.mjs");
      const logFile = join(dir, "frames.jsonl");
      writeFileSync(
        mockScript,
        `import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "s-live", model: "claude-sonnet-5", apiKeySource: "none" }) + "\\n");
let step = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  step++;
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ step, text: frame.message.content }) + "\\n");
  if (step === 1) {
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: false, num_turns: 1,
      structured_output: { text: "", calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }] },
      usage: { input_tokens: 20, output_tokens: 30, cache_creation_input_tokens: 12000, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 12000, ephemeral_1h_input_tokens: 0 } },
    }) + "\\n");
  } else {
    process.stdout.write(JSON.stringify({
      type: "stream_event", parent_tool_use_id: null,
      event: { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "StructuredOutput", input: {} } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "stream_event", parent_tool_use_id: null,
      event: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"text":"All clear.","calls":[]}' } },
    }) + "\\n");
    process.stdout.write(JSON.stringify({
      type: "result", subtype: "success", is_error: false, num_turns: 1,
      structured_output: { text: "All clear.", calls: [] },
      usage: { input_tokens: 15, output_tokens: 25, cache_creation_input_tokens: 180, cache_read_input_tokens: 12050, cache_creation: { ephemeral_5m_input_tokens: 180, ephemeral_1h_input_tokens: 0 } },
    }) + "\\n");
  }
}
`,
      );

      let spawns = 0;
      let spawnedArgs: readonly string[] = [];
      let spawnedEnv: NodeJS.ProcessEnv | undefined;
      let childExitCode: number | null = null;
      let resolveExited!: () => void;
      const exitedPromise = new Promise<void>(resolve => { resolveExited = resolve; });

      const session = createSubscriptionLeadSession(
        {
          provider: "claude-subscription",
          model: "sonnet",
          system: "SYSTEM-CANARY",
          coreTools: TOOLS,
          allSessionTools: [...TOOLS, { name: "find_tools", description: "find", inputSchema: { type: "object", properties: {} } }],
          effort: "high",
          streamingText: true,
        },
        {
          spawnChild: ((_cmd: string, args: readonly string[], opts: Parameters<typeof spawn>[2]) => {
            spawns++;
            spawnedArgs = args;
            spawnedEnv = opts?.env;
            const child = spawn(process.execPath, [mockScript], opts);
            child.once("close", code => { childExitCode = code; resolveExited(); });
            return child;
          }) as typeof spawn,
        },
      );

      expect(session.mode).toBe("claude-stream-json");
      const req1 = request("claude-subscription");
      const r1 = await session.step({ stepNumber: 1, request: req1 });
      expect(r1).toMatchObject({
        ok: true,
        answer: {
          calls: [{ id: "c1", name: "recap", args: {} }],
          cacheWriteTokens: 12000,
          cacheReadTokens: 0,
          uncachedInputTokens: 20,
          cacheTtl: "5m",
          modelReported: "claude-sonnet-5",
        },
      });

      const streamed: string[] = [];
      const r2 = await session.step({
        stepNumber: 2,
        request: { ...req1, onText: t => streamed.push(t) },
        followUp: {
          toolResults: [{ callId: "c1", name: "recap", result: '{"open":0}' }],
          dataDelta: '{"deltaVersion":1,"needsYou":{"removed":["t-1"]}}',
          stepBudget: "[Step 2/8 · 220s left · 09:00 UTC]",
        },
      });
      expect(r2).toMatchObject({
        ok: true,
        answer: {
          text: "All clear.",
          calls: [],
          cacheReadTokens: 12050,
          cacheWriteTokens: 180,
          uncachedInputTokens: 15,
          cacheTtl: "5m",
        },
      });
      expect(streamed.at(-1)).toBe("All clear.");

      await session.close();
      await exitedPromise;
      expect(spawns).toBe(1);
      expect(childExitCode).toBe(0);
      expect(spawnedArgs[spawnedArgs.indexOf("--effort") + 1]).toBe("high");
      expect(spawnedArgs).toEqual(expect.arrayContaining(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--exclude-dynamic-system-prompt-sections"]));
      for (const secretKey of ALL_CREDENTIAL_ENV) expect(spawnedEnv?.[secretKey]).toBeUndefined();

      const frames = readFileSync(logFile, "utf8").trim().split("\n").map(line => JSON.parse(line) as { step: number; text: string });
      expect(frames).toHaveLength(2);
      expect(frames[0]!.text).toContain("DATA:\nDATA-CANARY");
      expect(frames[1]!.text).not.toContain("DATA:\nDATA-CANARY");
      expect(frames[1]!.text).toContain("TOOL RESULTS:\n");
      expect(frames[1]!.text).toContain('DATA DELTA:\n{"deltaVersion":1,"needsYou":{"removed":["t-1"]}}');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Claude live session returns fallbackEligible:true on mid-reply crash and fallbackEligible:false on abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "so-claude-crash-"));
    try {
      const crashScript = join(dir, "crash-step2.mjs");
      writeFileSync(
        crashScript,
        `import { createInterface } from "node:readline";
let step = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type !== "user") continue;
  step++;
  if (step === 1) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, structured_output: { text: "", calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }] }, usage: { input_tokens: 10, output_tokens: 10 } }) + "\\n");
  } else {
    process.exit(1);
  }
}
`,
      );
      const session = createSubscriptionLeadSession(
        { provider: "claude-subscription", model: "default", system: "SYS", coreTools: TOOLS },
        { spawnChild: ((_c: string, _a: readonly string[], opts: Parameters<typeof spawn>[2]) => spawn(process.execPath, [crashScript], opts)) as typeof spawn },
      );
      try {
        expect(await session.step({ stepNumber: 1, request: request("claude-subscription") })).toMatchObject({ ok: true });
        expect(await session.step({ stepNumber: 2, request: request("claude-subscription"), followUp: { toolResults: [{ callId: "c1", name: "recap", result: "{}" }] } }))
          .toEqual({ ok: false, problem: "session-crashed", fallbackEligible: true });
      } finally {
        await session.close();
      }

      // Abort kills child and MUST NOT be fallback-eligible.
      const hangScript = join(dir, "hang.mjs");
      writeFileSync(hangScript, `process.stdin.resume(); process.stdout.write('{"type":"system","subtype":"init"}\\n');`);
      const controller = new AbortController();
      let ready!: () => void;
      const gotLine = new Promise<void>(resolve => { ready = resolve; });
      const hangSession = createSubscriptionLeadSession(
        { provider: "claude-subscription", model: "default", system: "SYS", coreTools: TOOLS },
        {
          spawnChild: ((_c: string, _a: readonly string[], opts: Parameters<typeof spawn>[2]) => {
            const proc = spawn(process.execPath, [hangScript], opts);
            proc.stdout?.once("data", () => ready());
            return proc;
          }) as typeof spawn,
        },
      );
      try {
        const pending = hangSession.step({ stepNumber: 1, request: { ...request("claude-subscription"), signal: controller.signal } });
        await gotLine;
        controller.abort();
        expect(await pending).toEqual({ ok: false, problem: "timeout", quiet: false, fallbackEligible: false });
      } finally {
        await hangSession.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([null, "high", "persistent"] as const)("Codex effort %s: live session resumes thread in a reply-private CODEX_HOME (not --ephemeral), records cached_input_tokens, and deletes CODEX_HOME on close", async effort => {
    const root = mkdtempSync(join(tmpdir(), "so-codex-src-"));
    leadModels(root);
    const sourceHome = join(root, ".codex");
    const chosen = { model: astra, ...(effort ? { effort } : {}) };
    try {
      writeFileSync(join(sourceHome, "auth.json"), '{"access_token":"dummy-auth-copy"}', { mode: 0o600 });
      mkdirSync(join(sourceHome, "sessions"), { recursive: true });
      writeFileSync(join(sourceHome, "sessions", "other-person.jsonl"), "secret-other-thread\n");

      const calls: { args: readonly string[]; stdin: string; codexHome: string | undefined }[] = [];
      const session = createSubscriptionLeadSession(
        { provider: "codex-subscription", ...chosen, system: "SYSTEM-CANARY", coreTools: TOOLS },
        {
          codexHomeSource: () => sourceHome,
          runner: async (_file, args, options) => {
            const ch = options?.env?.["CODEX_HOME"];
            calls.push({ args, stdin: options?.stdin ?? "", codexHome: ch });
            // Private CODEX_HOME gets auth.json copy but NEVER another person's sessions!
            expect(ch).toBeDefined();
            expect(ch).not.toBe(sourceHome);
            expect(existsSync(join(ch!, "auth.json"))).toBe(true);
            expect(readdirSync(join(ch!, "sessions"))).toEqual([]);
            if (calls.length === 1) {
              return {
                code: 0,
                stdout: [
                  JSON.stringify({ type: "thread.started", thread_id: "thr_reply_1" }),
                  JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ text: "", calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }] }) } }),
                  JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9000, cached_input_tokens: 0, output_tokens: 30 } }),
                ].join("\n"),
                stderr: "",
                timedOut: false,
                notFound: false,
              };
            }
            return {
              code: 0,
              stdout: [
                JSON.stringify({ type: "thread.started", thread_id: "thr_reply_1" }),
                JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: JSON.stringify({ text: "Done.", calls: [] }) } }),
                JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9250, cached_input_tokens: 9000, output_tokens: 25 } }),
              ].join("\n"),
              stderr: "",
              timedOut: false,
              notFound: false,
            };
          },
        },
      );

      expect(session.mode).toBe("codex-resume-thread");
      const r1 = await session.step({ stepNumber: 1, request: request("codex-subscription") });
      expect(r1).toMatchObject({ ok: true, answer: { tokensIn: 9000, cacheReadTokens: 0, uncachedInputTokens: 9000 } });

      const r2 = await session.step({
        stepNumber: 2,
        request: request("codex-subscription"),
        followUp: { toolResults: [{ callId: "c1", name: "recap", result: '{"ok":true}' }] },
      });
      expect(r2).toMatchObject({ ok: true, answer: { text: "Done.", tokensIn: 9250, cacheReadTokens: 9000, uncachedInputTokens: 250 } });

      const tail = [...LEAD_NATIVE_TOOLS_OFF.codex, "--model", astra, ...(effort ? ["-c", 'model_reasoning_effort="' + effort + '"'] : []), "-"];
      const flags = ["--ignore-user-config", "--ignore-rules", "--skip-git-repo-check"];
      const schema = ["--output-schema", expect.stringMatching(/response-schema\.json$/)];
      const first = ["--sandbox", "read-only", ...schema];
      expect(calls[0]!.args).toEqual(["exec", "--json", ...flags, ...first, ...tail]);
      expect(calls[1]!.args).toEqual(["exec", "resume", "thr_reply_1", "--json", ...flags, "-c", 'sandbox_mode="read-only"', ...schema, ...tail]);
      let oneShot: readonly string[] = [];
      await performSubscriptionLeadRequest({ ...request("codex-subscription"), ...chosen, codexHome: sourceHome }, async (_, args) => {
        oneShot = args;
        return { code: 1, stdout: "", stderr: "", timedOut: false, notFound: false };
      });
      expect(oneShot).toEqual(["exec", "--json", "--ephemeral", ...flags, ...first,
        "-c", 'approval_policy="never"', "-c", 'web_search="disabled"', "-c", "features.shell_tool=false",
        "-c", "features.unified_exec=false", "-c", "features.multi_agent=false", "-c", "features.skill_mcp_dependency_install=false", ...tail]);
      expect(calls[0]!.args).not.toContain("--ephemeral");
      expect(calls[1]!.args.slice(0, 3)).toEqual(["exec", "resume", "thr_reply_1"]);
      expect(calls[1]!.codexHome).toBe(calls[0]!.codexHome);
      expect(calls[1]!.stdin).toContain("TOOL RESULTS:\n");
      expect(calls[1]!.stdin).not.toContain("DATA:\nDATA-CANARY");

      const privateHome = calls[0]!.codexHome!;
      await session.close();
      expect(existsSync(privateHome)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("agy live session resumes via --conversation behind capability check and discards id on close; fixed session schema covers found tools", async () => {
    const calls: { file: string; args: readonly string[] }[] = [];
    const session = createSubscriptionLeadSession(
      { provider: "gemini-subscription", model: "default", system: "SYS", coreTools: TOOLS },
      {
        locate: bin => (bin === "agy" ? "/opt/agy" : null),
        probeHelp: () => "agy -p <prompt> --conversation <id>",
        runner: async (file, args) => {
          calls.push({ file, args });
          if (calls.length === 1) {
            return {
              code: 0,
              stdout: JSON.stringify({ event: "result", conversation_id: "conv_abc_1", result: { response: JSON.stringify({ text: "", calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }] }) } }),
              stderr: "",
              timedOut: false,
              notFound: false,
            };
          }
          return {
            code: 0,
            stdout: JSON.stringify({ event: "result", conversation_id: "conv_abc_1", result: { response: JSON.stringify({ text: "Finished.", calls: [] }) } }),
            stderr: "",
            timedOut: false,
            notFound: false,
          };
        },
      },
    );
    expect(session.mode).toBe("agy-conversation");
    expect(await session.step({ stepNumber: 1, request: request("gemini-subscription") })).toMatchObject({ ok: true });
    expect(await session.step({ stepNumber: 2, request: request("gemini-subscription"), followUp: { toolResults: [{ callId: "c1", name: "recap", result: "{}" }] } })).toMatchObject({ ok: true, answer: { text: "Finished." } });
    expect(calls[1]!.args.slice(0, 2)).toEqual(["--conversation", "conv_abc_1"]);
    await session.close();

    // Fixed session output schema includes all eligible tools when find_tools is offered.
    const findTool = { name: "find_tools", description: "find", inputSchema: { type: "object", properties: {} } };
    const extraTool = { name: "propose_flow", description: "flow", inputSchema: { type: "object", properties: {} } };
    const schema = subscriptionLeadSessionOutputSchema([...TOOLS, findTool], [...TOOLS, findTool, extraTool]) as {
      properties: { calls: { items: { properties: { name: { enum: string[] } } } } };
    };
    expect(schema.properties.calls.items.properties.name.enum).toEqual(["find_tools", "propose_flow", "recap"]);
    expect(composeSubscriptionFollowUpMessage({ toolResults: [{ callId: "c1", name: "recap", result: "{}" }], newTools: [extraTool] })).toContain("ADDITIONAL HOST TOOLS:");
    expect(composeSubscriptionFollowUpMessage({ toolResults: [], joinedMessages: ["One follow-up"] })).toBe(
      "OPERATOR MESSAGE (sent while you were working):\nOne follow-up",
    );
    expect(composeSubscriptionFollowUpMessage({ toolResults: [], joinedMessages: ["First", "Second"] })).toBe(
      "OPERATOR MESSAGES (sent while you were working):\nFirst\n\nSecond",
    );
  });
});

test.each(["agy", "gemini", "resumed"] as const)("only assistant text from %s streams, even across split lines", async mode => {
  const seen: string[] = [];
  const cli = mode === "gemini";
  const req = { ...request("gemini-subscription"), onText: (text: string) => seen.push(text) };
  const delta = (part: string) => cli
    ? { type: "message", role: "assistant", delta: true, content: part }
    : { event: "step_update", step_update: { step_type: "agent_response", text_delta: part } };
  const events: unknown[] = [
    cli ? { type: "message", role: "user", content: "private" }
      : { event: "step_update", step_update: { step_type: "tool", text_delta: '{"text":"private"}' } },
    ...(cli ? [] : [{ ...delta('{"text":"nested"}'), parent_tool_use_id: "nested" }]),
    delta('{"text":"One '), delta('two","calls":[]}'),
    cli ? { type: "result", status: "success" }
      : { event: "result", result: { response: '{"text":"Final","calls":[]}' } },
  ];
  const runner: Parameters<typeof performSubscriptionLeadRequest>[1] = async (_file, args, options) => {
    expect(args).toContain("stream-json");
    const stdout = events.map(e => JSON.stringify(e)).join("\n") + "\n";
    for (let i = 0; i < stdout.length; i += 13) options?.onStdout?.(stdout.slice(i, i + 13));
    return { code: 0, stdout, stderr: "", timedOut: false, notFound: false };
  };
  const locate = () => cli ? null : "/opt/agy";
  const session = createSubscriptionLeadSession({ provider: req.provider, model: req.model, system: req.system, coreTools: TOOLS },
    { locate, probeHelp: () => "agy --conversation <id>", runner });
  try {
    const result = mode === "resumed" ? await session.step({ request: req, stepNumber: 1 }) : await performSubscriptionLeadRequest(req, runner, locate);
    expect(seen).toEqual(["One ", "One two"]);
    expect(result).toMatchObject({ ok: true, answer: { text: cli ? "One two" : "Final" } });
    events.pop();
    // A preview alone, even alongside a response-shaped non-result, cannot settle a turn.
    if (!cli) events.push({ event: "step_update", response: '{"text":"Not final","calls":[]}' });
    expect(await performSubscriptionLeadRequest(req, runner, locate)).toMatchObject({ ok: false });
  } finally { await session.close(); }
});

test("agy 1.5.23 streams a real answer and the child starts with no API key", async () => {
  const fixture = readFileSync("test/fixtures/chat/agy-1.5.23.ndjson", "utf8");
  const seen: string[] = [];
  let witnessed = 0;
  const req = { ...request("gemini-subscription"), onText: (text: string) => seen.push(text),
    onKeyFreeGeminiDispatch: () => { witnessed++; return true; } };
  const result = await performSubscriptionLeadRequest(req, async (_file, _argv, options) => {
    expect(options?.beforeSpawn?.(["GEMINI_API_KEY"])).toBe(false);
    expect(options?.beforeSpawn?.(["GOOGLE_API_KEY"])).toBe(false);
    expect(options?.beforeSpawn?.()).toBe(false);
    expect(witnessed).toBe(0);
    return run(process.execPath, ["-e", `if(Object.keys(process.env).some(n => /API_KEY|GOOGLE_|GEMINI_/.test(n))) process.exit(1); process.stdin.resume().on("end", () => process.stdout.write(${JSON.stringify(fixture)}))`], options);
  }, () => "/opt/agy");
  expect(witnessed).toBe(1);
  expect(seen.length).toBeGreaterThan(2);
  expect(seen.at(-1)).toMatch(/^Tides are the regular rise/);
  expect(result).toMatchObject({ ok: true, answer: { text: seen.at(-1) } });
});

test("Gemini CLI never counts as key-free, and its startup words and refused tools don't lose a long reply", async () => {
  let witnessed = 0;
  const req = { ...request("gemini-subscription"), onText: () => {}, onKeyFreeGeminiDispatch: () => { witnessed++; return true; } };
  const say = (content: string) => JSON.stringify({ type: "message", role: "assistant", delta: true, content });
  const stdout = ["Loaded cached credentials.", JSON.stringify({ type: "init" }), say("Let me look."), JSON.stringify({ type: "tool_use" }),
    JSON.stringify({ type: "tool_result" }), say('{"text":"Done","calls":[]}'), JSON.stringify({ type: "result", status: "success" })].join("\n");
  const result = await performSubscriptionLeadRequest(req, async (_file, _args, options) => {
    expect(options?.beforeSpawn?.(["PATH", "HOME"])).toBe(true);
    // Every few words is its own event, so a short reply is many times its own size.
    expect(options?.maxBuffer).toBeGreaterThanOrEqual(16 * 64 * 1024);
    return { code: 0, stdout, stderr: "", timedOut: false, notFound: false };
  }, () => null);
  expect(witnessed).toBe(0);
  expect(result).toMatchObject({ ok: true, answer: { text: "Done" } });
});
