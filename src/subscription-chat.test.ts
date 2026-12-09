import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { deterministicJson } from "./canonical-json.js";
import { run } from "./exec.js";
import { ALL_CREDENTIAL_ENV } from "./provider.js";
import {
  composeSubscriptionLeadParts,
  composeSubscriptionLeadPrompt,
  parseSubscriptionLeadAnswer,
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
    expect(parseSubscriptionLeadAnswer(JSON.stringify({ text: "a", calls: [{ id: "c", name: "recap", argumentsJson: "[]" }] }))).toMatchObject({ ok: false, problem: "bad-tool-call" });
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
