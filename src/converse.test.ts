import { describe, test, expect } from "vitest";
import {
  strictJsonParse,
  parseAssistantEnvelope,
  parseProviderWrapper,
  parseLeadProviderWrapper,
  performChatRequest,
  performLeadRequest,
  composeRequest,
  composeLeadRequest,
  attachLeadStepBudget,
  supportsAnthropicDeferredTools,
  supportsAnthropicEffort,
  type LeadHistoryMessage,
  ANTHROPIC_MID_CONVERSATION_TOOL_CHANGES_BETA,
  priceOf,
  priceForConfig,
  worstCaseForPrice,
  settleForPrice,
  settleWithCache,
  credentialKeyOf,
  fetchOpenRouterCatalog,
  leadWorstCaseForPrice,
  maxOutputTokensForModel,
  LEAD_THINKING_CAP_BYTES,
  LEAD_TOOL_CALL_CAP_BYTES,
  MAX_OUTPUT_TOKENS,
  REPLY_CAP_BYTES,
} from "./converse.js";

describe("strict JSON — what JSON.parse forgives, this refuses", () => {
  const parse = (text: string) => strictJsonParse(Buffer.from(text, "utf8"), 10_000, 4);

  test("duplicate keys are refused at every level", () => {
    expect(parse('{"a":1,"a":2}')).toMatchObject({ ok: false, problem: "duplicate-key" });
    expect(parse('{"a":{"b":1,"b":2}}')).toMatchObject({ ok: false, problem: "duplicate-key" });
    expect(parse('{"a":[{"x":1},{"x":1}]}')).toMatchObject({ ok: true }); // same key, different objects: fine
  });

  test("depth, size, and encoding are bounded", () => {
    expect(parse('{"a":{"b":{"c":{"d":{"e":1}}}}}')).toMatchObject({ ok: false, problem: "too-deep" });
    expect(strictJsonParse(Buffer.alloc(10_001, 0x20), 10_000)).toMatchObject({ ok: false, problem: "over-size" });
    expect(strictJsonParse(Buffer.from([0x22, 0xff, 0xfe, 0x22]), 10_000)).toMatchObject({ ok: false, problem: "not-utf8" });
    expect(parse('{"a":"escaped \\" quote","b":2}')).toMatchObject({ ok: true });
  });
});

describe("the assistant envelope — exactly one shape, atomic proposals", () => {
  const good = {
    chatEnvelope: 1,
    reply: "Two tasks are stalled behind the vendor hold.",
    proposals: [
      {
        kind: "task", repoId: "r1", title: "Fix the flaky webhook test", goal: "Deflake it.", outOfScope: null, touches: [],
        acceptance: [{ id: "c1", statement: "The webhook test no longer flakes.", how: null, evidence: ["check"] }],
      },
    ],
  };

  test("a valid envelope parses whole", () => {
    const parsed = parseAssistantEnvelope(JSON.stringify(good));
    if (!parsed.ok) throw new Error(parsed.problem);
    expect(parsed.envelope.proposals).toHaveLength(1);
    expect(parsed.proposalsDiscarded).toBe(false);
  });

  test("extra keys, wrong version, and oversize replies refuse the whole document", () => {
    expect(parseAssistantEnvelope(JSON.stringify({ ...good, extra: 1 }))).toMatchObject({ ok: false, problem: "wrong-keys" });
    expect(parseAssistantEnvelope(JSON.stringify({ ...good, chatEnvelope: 2 }))).toMatchObject({ ok: false, problem: "wrong-version" });
    expect(
      parseAssistantEnvelope(JSON.stringify({ ...good, reply: "x".repeat(REPLY_CAP_BYTES + 1) })),
    ).toMatchObject({ ok: false, problem: "bad-reply" });
    expect(parseAssistantEnvelope("the answer is: " + JSON.stringify(good))).toMatchObject({ ok: false });
  });

  test("one bad proposal discards ALL proposals but keeps the reply", () => {
    const mixed = {
      ...good,
      proposals: [
        ...good.proposals,
        { kind: "task", repoId: "r1", title: "ok", goal: "ok", outOfScope: null, touches: [], smuggled: true },
      ],
    };
    const parsed = parseAssistantEnvelope(JSON.stringify(mixed));
    if (!parsed.ok) throw new Error(parsed.problem);
    expect(parsed.proposalsDiscarded).toBe(true);
    expect(parsed.envelope.proposals).toHaveLength(0);
    expect(parsed.envelope.reply).toBe(good.reply);
  });

  test("proposal fields hold the door's honesty rules", () => {
    const bidi = { ...good, proposals: [{ ...good.proposals[0], title: "fix ‮gnihtemos" }] };
    expect(parseAssistantEnvelope(JSON.stringify(bidi))).toMatchObject({ ok: true, proposalsDiscarded: true });
    const badRepo = { ...good, proposals: [{ ...good.proposals[0], repoId: "/etc" }] };
    expect(parseAssistantEnvelope(JSON.stringify(badRepo))).toMatchObject({ ok: true, proposalsDiscarded: true });
    // Routines became scheduled flows (v115): a routine-shaped proposal is no longer a draft.
    const routine = {
      ...good,
      proposals: [
        {
          kind: "routine", repoId: "r2", name: "nightly-deps", goal: "g", outOfScope: null, touches: [], schedule: "daily:03:30",
          acceptance: [{ id: "c1", statement: "g happens.", how: null, evidence: ["manual-review"] }],
        },
      ],
    };
    expect(parseAssistantEnvelope(JSON.stringify(routine))).toMatchObject({ ok: true, proposalsDiscarded: true });
    const four = { ...good, proposals: Array.from({ length: 4 }, () => good.proposals[0]) };
    expect(parseAssistantEnvelope(JSON.stringify(four))).toMatchObject({ ok: false, problem: "bad-proposals" });
  });
});

describe("the provider wrapper — layer one", () => {
  test("anthropic: one text block with usage, tool use refused", () => {
    const valid = parseProviderWrapper(
      "anthropic-api",
      Buffer.from(
        JSON.stringify({
          type: "message",
          content: [{ type: "text", text: "{}" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
      ),
    );
    expect(valid).toMatchObject({ ok: true, answer: { tokensIn: 100, tokensOut: 50 } });
    expect(
      parseProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "text", text: "x" }], stop_reason: "tool_use", usage: { input_tokens: 1, output_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: false, problem: "tool-call" });
    expect(
      parseProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }], usage: { input_tokens: 1, output_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: false, problem: "not-one-block" });
    expect(
      parseProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({ type: "message", content: [{ type: "text", text: "x" }] }))),
    ).toMatchObject({ ok: false, problem: "no-usage" });
    const withThinking = parseProviderWrapper(
      "anthropic-api",
      Buffer.from(
        JSON.stringify({
          type: "message",
          content: [
            { type: "redacted_thinking", data: "enc-payload" },
            { type: "thinking", thinking: "Inspecting fleet state.", signature: "sig-1" },
            { type: "text", text: "{}" },
          ],
          stop_reason: "end_turn",
          usage: { input_tokens: 100, output_tokens: 50 },
        }),
      ),
    );
    expect(withThinking).toMatchObject({ ok: true, answer: { text: "{}", tokensIn: 100, tokensOut: 50 } });
  });

  test("lead direct API scales max_tokens by model, accepts thinking blocks, and allows larger tool calls", () => {
    const reqFor = (provider: "anthropic-api" | "openrouter-api", model: string) =>
      JSON.parse(composeLeadRequest({ provider, model, key: "k", system: "s", dataDocument: "{}", history: [{ role: "operator", text: "hi" }], tools: [] }).body) as { max_tokens: number };
    for (const family of ["opus", "sonnet"]) {
      expect(reqFor("anthropic-api", `claude-${family}-5-6`).max_tokens).toBe(32_000);
      expect(reqFor("openrouter-api", `anthropic/claude-${family}-5.6`).max_tokens).toBe(32_000);
    }
    expect(reqFor("anthropic-api", "claude-opus-5-5").max_tokens).toBe(32_000);
    expect(reqFor("anthropic-api", "claude-sonnet-5").max_tokens).toBe(32_000);
    expect(reqFor("anthropic-api", "claude-sonnet-5-5").max_tokens).toBe(32_000);
    expect(reqFor("anthropic-api", "claude-fable-5-1").max_tokens).toBe(32_000);
    expect(reqFor("anthropic-api", "claude-fable-5-2").max_tokens).toBe(32_000);
    expect(reqFor("anthropic-api", "claude-haiku-5-5").max_tokens).toBe(16_384);
    expect(reqFor("anthropic-api", "claude-haiku-4-5").max_tokens).toBe(8_192);
    expect(reqFor("anthropic-api", "claude-3-opus-20240229").max_tokens).toBe(4_096);
    expect(reqFor("openrouter-api", "anthropic/claude-opus-5.5").max_tokens).toBe(32_000);
    expect(reqFor("openrouter-api", "anthropic/claude-haiku-5.5").max_tokens).toBe(16_384);
    expect(reqFor("openrouter-api", "openai/gpt-5.2").max_tokens).toBe(16_384);
    expect(reqFor("openrouter-api", "openai/gpt-4-turbo").max_tokens).toBe(4_096);
    expect(reqFor("openrouter-api", "google/gemini-helium").max_tokens).toBe(16_384);
    expect(maxOutputTokensForModel("unknown-custom-model")).toBe(MAX_OUTPUT_TOKENS);

    const parsed = parseLeadProviderWrapper(
      "anthropic-api",
      Buffer.from(
        JSON.stringify({
          type: "message",
          content: [
            { type: "redacted_thinking", data: "opaque-redacted" },
            { type: "thinking", thinking: "Need to check tasks.", signature: "sig-123" },
            { type: "text", text: "Checking now." },
            { type: "tool_use", id: "call-1", name: "propose_task", input: { goal: "g".repeat(3_500) } },
          ],
          usage: { input_tokens: 200, output_tokens: 3_000 },
        }),
      ),
    );
    expect(parsed.ok, parsed.ok ? "" : parsed.problem).toBe(true);
    expect(LEAD_TOOL_CALL_CAP_BYTES).toBeGreaterThanOrEqual(8_192);
    // Unsigned thinking block or unknown block type is still refused.
    expect(
      parseLeadProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "thinking", thinking: "no sig" }], usage: { input_tokens: 1, output_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: false, problem: "bad-block" });
    expect(
      parseLeadProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "server_tool_use", id: "x" }], usage: { input_tokens: 1, output_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: false, problem: "bad-block" });
    // Summarized/omitted thinking (empty string with signature) is valid; oversized thinking is capped.
    expect(
      parseLeadProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "thinking", thinking: "", signature: "sig-omitted" }, { type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: true });
    expect(
      parseLeadProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "thinking", thinking: "x".repeat(LEAD_THINKING_CAP_BYTES), signature: "sig-big" }, { type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: false, problem: "thinking-over-cap" });
    // Model-scaled output ceiling is enforced in parseLeadProviderWrapper.
    const opusMax = maxOutputTokensForModel("claude-opus-5-5");
    expect(
      parseLeadProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 25_000 } })),
        opusMax,
      ),
    ).toMatchObject({ ok: true, answer: { tokensOut: 25_000 } });
    expect(
      parseLeadProviderWrapper(
        "anthropic-api",
        Buffer.from(JSON.stringify({ type: "message", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: opusMax + 1 } })),
        opusMax,
      ),
    ).toMatchObject({ ok: false, problem: "no-usage" });
    // Interleaved thinking + tool_use order is preserved unchanged; empty text blocks are omitted; cache_control never attaches to thinking blocks.
    const interleaved = parseLeadProviderWrapper(
      "anthropic-api",
      Buffer.from(
        JSON.stringify({
          type: "message",
          content: [
            { type: "thinking", thinking: "step a", signature: "sig-a" },
            { type: "tool_use", id: "c1", name: "recap", input: {} },
            { type: "redacted_thinking", data: "redacted-b" },
            { type: "text", text: "" },
            { type: "thinking", thinking: "step b", signature: "sig-b" },
            { type: "tool_use", id: "c2", name: "list_repos", input: {} },
          ],
          usage: { input_tokens: 50, output_tokens: 20 },
        }),
      ),
    );
    if (!interleaved.ok) throw new Error(interleaved.problem);
    const nextReq = composeLeadRequest({
      provider: "anthropic-api",
      model: "claude-opus-5-5",
      key: "k",
      system: "s",
      dataDocument: "{}",
      cache: { coreTools: 0 },
      tools: [],
      history: [
        { role: "operator", text: "check" },
        {
          role: "assistant",
          text: interleaved.answer.text,
          calls: interleaved.answer.calls,
          ...(interleaved.answer.thinking === undefined ? {} : { thinking: interleaved.answer.thinking }),
          ...(interleaved.answer.assistantBlocks === undefined ? {} : { blocks: interleaved.answer.assistantBlocks }),
        },
      ],
    });
    const nextMessages = (JSON.parse(nextReq.body) as { messages: { role: string; content: Record<string, unknown>[] }[] }).messages;
    const assistantBlocks = nextMessages[1]!.content;
    expect(assistantBlocks.map(b => b["type"])).toEqual(["thinking", "tool_use", "redacted_thinking", "thinking", "tool_use"]);
    for (const block of assistantBlocks) {
      if (block["type"] === "thinking" || block["type"] === "redacted_thinking") expect(block["cache_control"]).toBeUndefined();
    }
    expect(assistantBlocks.at(-1)?.["cache_control"]).toEqual({ type: "ephemeral" });
    // Assistant message ending in only thinking blocks gets no cache_control attached to thinking.
    const thinkingOnlyReq = composeLeadRequest({
      provider: "anthropic-api",
      model: "claude-opus-5-5",
      key: "k",
      system: "s",
      dataDocument: "{}",
      cache: { coreTools: 0 },
      tools: [],
      history: [
        { role: "operator", text: "check" },
        { role: "assistant", text: "", calls: [], blocks: [{ type: "thinking", thinking: "only", signature: "sig-only" }] },
      ],
    });
    const onlyBlocks = (JSON.parse(thinkingOnlyReq.body) as { messages: { role: string; content: Record<string, unknown>[] }[] }).messages[1]!.content;
    expect(onlyBlocks).toEqual([{ type: "thinking", thinking: "only", signature: "sig-only" }]);
  });

  test("composeLeadRequest serializes tool schemas and tool call args deterministically while preserving signed thinking blocks", () => {
    const schemaA = { name: "recap", description: "sum", inputSchema: { type: "object", required: ["a"], properties: { z: { type: "string" }, a: { type: "number" } } } };
    const schemaB = { name: "recap", description: "sum", inputSchema: { properties: { a: { type: "number" }, z: { type: "string" } }, required: ["a"], type: "object" } };
    const reqA = composeLeadRequest({
      provider: "anthropic-api", model: "claude-sonnet-5", key: "k", system: "s", dataDocument: "{}",
      tools: [schemaA], history: [{ role: "operator", text: "hi" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "recap", args: { z: 2, a: 1 } }] }],
    });
    const reqB = composeLeadRequest({
      provider: "anthropic-api", model: "claude-sonnet-5", key: "k", system: "s", dataDocument: "{}",
      tools: [schemaB], history: [{ role: "operator", text: "hi" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "recap", args: { a: 1, z: 2 } }] }],
    });
    expect(reqA.body).toBe(reqB.body);
    expect(reqA.body).toContain('"properties":{"a":{"type":"number"},"z":{"type":"string"}}');
    const orA = composeLeadRequest({
      provider: "openrouter-api", model: "anthropic/claude-sonnet-5", key: "k", system: "s", dataDocument: "{}",
      tools: [schemaA], history: [{ role: "operator", text: "hi" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "recap", args: { z: 2, a: 1 } }] }],
    });
    const orB = composeLeadRequest({
      provider: "openrouter-api", model: "anthropic/claude-sonnet-5", key: "k", system: "s", dataDocument: "{}",
      tools: [schemaB], history: [{ role: "operator", text: "hi" }, { role: "assistant", text: "", calls: [{ id: "c1", name: "recap", args: { a: 1, z: 2 } }] }],
    });
    expect(orA.body).toBe(orB.body);
    expect(orA.body).toContain('\\"a\\":1,\\"z\\":2');
  });

  test("openrouter: one choice, tool calls refused, usage required", () => {
    const valid = parseProviderWrapper(
      "openrouter-api",
      Buffer.from(
        JSON.stringify({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 7, completion_tokens: 3 } }),
      ),
    );
    expect(valid).toMatchObject({ ok: true, answer: { tokensIn: 7, tokensOut: 3 } });
    expect(
      parseProviderWrapper(
        "openrouter-api",
        Buffer.from(JSON.stringify({ choices: [{ message: { content: "x", tool_calls: [] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } })),
      ),
    ).toMatchObject({ ok: false, problem: "tool-call" });
  });
});

describe("money — pinned prices, integer micro-dollars, fail closed", () => {
  test("worst case covers every prompt byte and the whole output allowance", () => {
    const price = priceOf("claude-sonnet-5")!;
    expect(price).toEqual({ inMicrousd: 2, outMicrousd: 10 });
    expect(priceOf("anthropic/claude-sonnet-5")).toEqual({ inMicrousd: 2, outMicrousd: 10 });
    expect(priceOf("claude-opus-5")).toEqual({ inMicrousd: 5, outMicrousd: 25 });
    expect(worstCaseForPrice(price, 3_000)).toBe(1_000 * 2 + MAX_OUTPUT_TOKENS * 10);
    expect(worstCaseForPrice(price, 3_000, maxOutputTokensForModel("claude-sonnet-5"))).toBe(1_000 * 2 + 32_000 * 10);
    expect(leadWorstCaseForPrice(price, 3_000, { steps: 1, maxOutputTokens: 32_000, thinkingCap: 0 })).toBe(1_000 * 2 + 32_000 * 10);
    expect(priceOf("some-unpriced-model")).toBeNull();
    for (const id of ["claude-opus-5-6", "anthropic/claude-opus-5.6"]) expect(priceOf(id)).toEqual({ inMicrousd: 4, outMicrousd: 20 });
    for (const id of ["claude-sonnet-5-6", "anthropic/claude-sonnet-5.6"]) expect(priceOf(id)).toEqual({ inMicrousd: 2, outMicrousd: 10 });
    // Models without a confirmed static fallback price stay live-price only (null here).
    for (const liveOnly of ["openai/gpt-5.2", "claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-fable-5-2"]) {
      expect(priceOf(liveOnly)).toBeNull();
    }
    expect(settleForPrice(price, 100, 10)).toBe(200 + 100);
    expect(settleForPrice(priceOf("claude-opus-5")!, 100, 10)).toBe(500 + 250);
    // Exact fractional per-million prices (e.g. GPT-5.2 $1.75/$14): settlement and reservation use exact rates, rounded up once at the end.
    const gpt52 = { inMicrousd: 1.75, outMicrousd: 14 };
    expect(settleForPrice(gpt52, 1_000_000, 0)).toBe(1_750_000);
    expect(settleForPrice(gpt52, 1, 0)).toBe(2);
    expect(settleWithCache(gpt52, { tokensIn: 1_000_000, tokensOut: 0 }, "openai/gpt-5.2")).toBe(1_750_000);
    expect(settleWithCache(gpt52, { tokensIn: 1, tokensOut: 0 }, "openai/gpt-5.2")).toBe(2);
    expect(worstCaseForPrice(gpt52, 3_000, 16_384)).toBe(1_000 * 1.75 + 16_384 * 14);
    expect(worstCaseForPrice(gpt52, 3, 0)).toBe(2);
    expect(leadWorstCaseForPrice(gpt52, 3_000_000, { steps: 1, maxOutputTokens: 0, thinkingCap: 0 })).toBe(1_750_000);
    expect(leadWorstCaseForPrice(gpt52, 3, { steps: 1, maxOutputTokens: 0, thinkingCap: 0 })).toBe(2);
  });

  test("priceForConfig replaces known-superseded fallback pins with cached live price or corrected fallback and keeps non-stale pins", () => {
    expect(priceForConfig({ model: "claude-opus-5", priceInMicrousd: 15, priceOutMicrousd: 75 })).toEqual({ inMicrousd: 5, outMicrousd: 25 });
    expect(priceForConfig({ model: "claude-sonnet-5", priceInMicrousd: 3, priceOutMicrousd: 15 })).toEqual({ inMicrousd: 2, outMicrousd: 10 });
    expect(priceForConfig({ model: "anthropic/claude-sonnet-5", priceInMicrousd: 3, priceOutMicrousd: 15 })).toEqual({ inMicrousd: 2, outMicrousd: 10 });
    // Removed unverified GPT-5.2 fallback ($2/$8): replaced by exact cached live price when present, else null (fail closed).
    expect(priceForConfig({ model: "openai/gpt-5.2", priceInMicrousd: 2, priceOutMicrousd: 8 }, { inMicrousd: 1.75, outMicrousd: 14 })).toEqual({ inMicrousd: 1.75, outMicrousd: 14 });
    expect(priceForConfig({ model: "openai/gpt-5.2", priceInMicrousd: 2, priceOutMicrousd: 8 })).toBeNull();
    // A cached catalog entry repeating a known-superseded price is treated as stale too and never defeats correction.
    expect(priceForConfig({ model: "claude-opus-5", priceInMicrousd: 15, priceOutMicrousd: 75 }, { inMicrousd: 15, outMicrousd: 75 })).toEqual({ inMicrousd: 5, outMicrousd: 25 });
    expect(priceForConfig({ model: "claude-opus-5", priceInMicrousd: null, priceOutMicrousd: null }, { inMicrousd: 15, outMicrousd: 75 })).toEqual({ inMicrousd: 5, outMicrousd: 25 });
    expect(priceForConfig({ model: "claude-sonnet-5", priceInMicrousd: 3, priceOutMicrousd: 15 }, { inMicrousd: 3, outMicrousd: 15 })).toEqual({ inMicrousd: 2, outMicrousd: 10 });
    expect(priceForConfig({ model: "openai/gpt-5.2", priceInMicrousd: 2, priceOutMicrousd: 8 }, { inMicrousd: 2, outMicrousd: 8 })).toBeNull();
    expect(priceForConfig({ model: "openai/gpt-5.2", priceInMicrousd: null, priceOutMicrousd: null }, { inMicrousd: 2, outMicrousd: 8 })).toBeNull();
    // A pin the catalog's former whole-dollar rounding wrote ($2/$14 for $1.75/$14) gives way to the exact catalog price.
    expect(priceForConfig({ model: "openai/gpt-5.2", priceInMicrousd: 2, priceOutMicrousd: 14 }, { inMicrousd: 1.75, outMicrousd: 14 })).toEqual({ inMicrousd: 1.75, outMicrousd: 14 });
    // Non-stale pins (e.g. from a live catalog) stay intact.
    expect(priceForConfig({ model: "claude-opus-5", priceInMicrousd: 4, priceOutMicrousd: 20 })).toEqual({ inMicrousd: 4, outMicrousd: 20 });
    expect(priceForConfig({ model: "claude-opus-5-5", priceInMicrousd: 4, priceOutMicrousd: 20 })).toEqual({ inMicrousd: 4, outMicrousd: 20 });
  });

  test("settleWithCache computes exact cache read/write cost and rounds once at the end", () => {
    const sonnet5 = priceOf("claude-sonnet-5")!;
    // 1M cached reads at Sonnet 5 ($2/MTok * 0.1) = $0.20 (200_000 microusd), not $1.00.
    expect(settleWithCache(sonnet5, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "claude-sonnet-5")).toBe(200_000);
    // 1M cached writes at Sonnet 5 ($2/MTok * 1.25) = $2.50 (2_500_000 microusd), not $3.00.
    expect(settleWithCache(sonnet5, { tokensIn: 1_000_000, tokensOut: 0, cacheWriteTokens: 1_000_000 }, "claude-sonnet-5")).toBe(2_500_000);
    // 1M 1h cached writes at Sonnet 5 ($2/MTok * 2.0) = $4.00 (4_000_000 microusd).
    expect(settleWithCache(sonnet5, { tokensIn: 1_000_000, tokensOut: 0, cacheWriteTokens: 1_000_000, cacheTtl: "1h" }, "claude-sonnet-5")).toBe(4_000_000);
    // Mixed-TTL cache writes (500k 5m @ 1.25x + 500k 1h @ 2.0x) at Sonnet 5 ($2/MTok) = $1.25 + $2.00 = $3.25 (3_250_000 µ$), not $4.00.
    const mixedParsed = parseLeadProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message",
      model: "claude-sonnet-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 1_000_000,
        cache_creation: { ephemeral_5m_input_tokens: 500_000, ephemeral_1h_input_tokens: 500_000 },
      },
    })));
    expect(mixedParsed.ok).toBe(true);
    if (!mixedParsed.ok) throw new Error(mixedParsed.problem);
    expect(mixedParsed.answer).toMatchObject({
      tokensIn: 1_000_000,
      cacheWriteTokens: 1_000_000,
      cacheWrite5mTokens: 500_000,
      cacheWrite1hTokens: 500_000,
      cacheTtl: "1h",
    });
    expect(settleWithCache(sonnet5, mixedParsed.answer, "claude-sonnet-5")).toBe(3_250_000);
    // Partial split (500k 5m reported out of 1M total writes): unclassified remainder falls back to conservative 2.0x rate.
    expect(settleWithCache(sonnet5, { tokensIn: 1_000_000, tokensOut: 0, cacheWriteTokens: 1_000_000, cacheWrite5mTokens: 500_000 }, "claude-sonnet-5")).toBe(3_250_000);
    // Contradictory split (5m + 1h > cache_creation_input_tokens): wrapper omits split and settles conservatively at 1h rate.
    const contradictory = parseLeadProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message",
      model: "claude-sonnet-5",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "ok" }],
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 500_000,
        cache_creation: { ephemeral_5m_input_tokens: 400_000, ephemeral_1h_input_tokens: 400_000 },
      },
    })));
    expect(contradictory.ok).toBe(true);
    if (!contradictory.ok) throw new Error(contradictory.problem);
    expect(contradictory.answer.cacheWrite5mTokens).toBeUndefined();
    expect(contradictory.answer.cacheWrite1hTokens).toBeUndefined();
    expect(settleWithCache(sonnet5, contradictory.answer, "claude-sonnet-5")).toBe(2_000_000);
    // Fractional micro-dollars combine before rounding up once at the end (2.5 + 0.2 = 2.7 -> 3, not 3 + 1 = 4).
    expect(settleWithCache(sonnet5, { tokensIn: 2, tokensOut: 0, cacheWriteTokens: 1, cacheReadTokens: 1 })).toBe(3);
    expect(settleWithCache(sonnet5, { tokensIn: 1, tokensOut: 0, cacheReadTokens: 1 })).toBe(1);
    for (const id of ["claude-opus-5-6", "anthropic/claude-opus-5.6", "claude-sonnet-5-6", "anthropic/claude-sonnet-5.6"]) {
      expect(settleWithCache(priceOf(id)!, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, id))
        .toBe(id.includes("opus") ? 200_000 : 100_000);
    }
    // Model-specific published cache read multipliers: Opus/Sonnet 5.5+ -> 0.05x, Fable/Mythos 5.1+ -> 0.025x, others (incl. dated Opus 5 and Haiku 5.5) -> 0.1x.
    expect(settleWithCache({ inMicrousd: 5, outMicrousd: 25 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "claude-opus-5-20260501")).toBe(500_000);
    expect(settleWithCache({ inMicrousd: 4, outMicrousd: 20 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "claude-opus-5-5")).toBe(200_000);
    expect(settleWithCache({ inMicrousd: 4, outMicrousd: 20 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "anthropic/claude-opus-5.5")).toBe(200_000);
    expect(settleWithCache({ inMicrousd: 2, outMicrousd: 10 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "claude-sonnet-5-5")).toBe(100_000);
    expect(settleWithCache({ inMicrousd: 1, outMicrousd: 5 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "claude-haiku-5-5")).toBe(100_000);
    expect(settleWithCache({ inMicrousd: 4, outMicrousd: 20 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "claude-fable-5-2")).toBe(100_000);
    expect(settleWithCache({ inMicrousd: 4, outMicrousd: 20 }, { tokensIn: 1_000_000, tokensOut: 0, cacheReadTokens: 1_000_000 }, "anthropic/claude-mythos-5.1")).toBe(100_000);
  });

  test("the credential identity is full-width and domain-separated", () => {
    const a = credentialKeyOf("anthropic-api", "sk-ant-xxx");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(credentialKeyOf("openrouter-api", "sk-ant-xxx")).not.toBe(a);
  });
});

describe("the one network call", () => {
  test.each(["anthropic-api", "openrouter-api"] as const)("%s tool chat refuses auth, quota, service, and connection failures", async provider => {
    const request = { url: "https://provider.invalid/chat", headers: {}, body: "{}" };
    for (const status of [401, 429, 503]) {
      expect(await performLeadRequest(request, provider, new AbortController().signal, async () => new Response("{}", { status })))
        .toEqual({ ok: false, problem: `status-${status}` });
    }
    const failedFetch: typeof fetch = async () => { throw new Error("connection closed"); };
    expect(await performLeadRequest(request, provider, new AbortController().signal, failedFetch))
      .toEqual({ ok: false, problem: "network" });
    const aborted = new AbortController();
    aborted.abort();
    expect(await performLeadRequest(request, provider, aborted.signal, failedFetch))
      .toEqual({ ok: false, problem: "timeout" });
  });

  const args = {
    provider: "anthropic-api" as const,
    model: "claude-sonnet-5",
    key: "sk-test",
    dataDocument: '{"repos":[]}',
    userMessage: "what is stalled?",
    signal: new AbortController().signal,
  };

  const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

  test("a clean answer comes back parsed with usage", async () => {
    const result = await performChatRequest(args, async () =>
      jsonResponse({ type: "message", content: [{ type: "text", text: "{\"ok\":1}" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 2 } }),
    );
    expect(result).toMatchObject({ ok: true, answer: { text: '{"ok":1}' } });
  });

  test("bad status, wrong content type, and oversize bodies refuse typed", async () => {
    expect(await performChatRequest(args, async () => jsonResponse({}, { status: 500 }))).toMatchObject({ ok: false, problem: "status-500" });
    expect(
      await performChatRequest(args, async () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } })),
    ).toMatchObject({ ok: false, problem: "not-json-content" });
    const huge = new Response(new Uint8Array(300_000), { status: 200, headers: { "content-type": "application/json" } });
    expect(await performChatRequest(args, async () => huge)).toMatchObject({ ok: false, problem: "over-size" });
  });

  test("the request itself carries no tools and pins max_tokens", () => {
    const request = composeRequest({ provider: "anthropic-api", model: "m", key: "k", dataDocument: "{}", userMessage: "hi" });
    const body = JSON.parse(request.body);
    expect(body.tools).toBeUndefined();
    expect(body.max_tokens).toBe(MAX_OUTPUT_TOKENS);
    expect(request.headers["x-api-key"]).toBe("k");
    // The operator message rides as JSON-encoded data, not instructions.
    expect(body.messages[0].content).toContain('"hi"');
  });
});

describe("the OpenRouter catalog — every model arrives with the price that will be pinned", () => {
  const catalog = (data: unknown) =>
    new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });

  test("models parse with exact per-million prices; dynamic pricing is excluded, not guessed", async () => {
    const got = await fetchOpenRouterCatalog("sk-or-test", async () =>
      catalog([
        { id: "anthropic/claude-sonnet-5", pricing: { prompt: "0.000003", completion: "0.000015" } },
        { id: "openai/gpt-5.2", pricing: { prompt: "0.00000175", completion: "0.000014" } },
        { id: "cheap/model", pricing: { prompt: "0.0000001", completion: "0.0000002" } },
        { id: "free/model", pricing: { prompt: "0", completion: "0" } },
        { id: "openrouter/auto", pricing: { prompt: "-1", completion: "-1" } },
        { id: "broken/model", pricing: { prompt: "soon", completion: "0.001" } },
      ]),
    );
    if (!got.ok) throw new Error(got.problem);
    const ids = got.models.map(one => one.id);
    expect(ids).toContain("anthropic/claude-sonnet-5");
    expect(ids).toContain("openai/gpt-5.2");
    expect(ids).toContain("free/model");
    expect(ids).not.toContain("openrouter/auto");
    expect(ids).not.toContain("broken/model");
    const sonnet = got.models.find(one => one.id === "anthropic/claude-sonnet-5");
    expect(sonnet?.price).toEqual({ inMicrousd: 3, outMicrousd: 15 });
    const gpt52 = got.models.find(one => one.id === "openai/gpt-5.2");
    expect(gpt52?.price).toEqual({ inMicrousd: 1.75, outMicrousd: 14 });
    // Sub-micro-dollar prices stay exact per million tokens, and settlement rounds up once so a paid model never reads free.
    const cheap = got.models.find(one => one.id === "cheap/model");
    expect(cheap?.price).toEqual({ inMicrousd: 0.1, outMicrousd: 0.2 });
    expect(settleForPrice(cheap!.price, 1, 0)).toBe(1);
    expect(settleForPrice(cheap!.price, 1_000_000, 0)).toBe(100_000);
    const free = got.models.find(one => one.id === "free/model");
    expect(free?.price).toEqual({ inMicrousd: 0, outMicrousd: 0 });
  });

  test("a broken catalog refuses typed — never an empty 'everything is free' list", async () => {
    expect(await fetchOpenRouterCatalog("k", async () => new Response("nope", { status: 500 }))).toMatchObject({
      ok: false,
      problem: "status-500",
    });
    expect(
      await fetchOpenRouterCatalog("k", async () => catalog("not-an-array")),
    ).toMatchObject({ ok: false, problem: "wrong-shape" });
  });
});

describe("direct Anthropic deferred tools and mid-conversation tool_addition", () => {
  test("capability check enables only supported direct Anthropic models", () => {
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-opus-5")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-opus-4-8-20260701")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-sonnet-5-5")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-opus-5-6")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-sonnet-5-6")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-haiku-5-5")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-fable-5")).toBe(true);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-mythos-5")).toBe(true);
    // Older/unsupported models and OpenRouter stay on the fallback path.
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-sonnet-5")).toBe(false);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-opus-4-7")).toBe(false);
    expect(supportsAnthropicDeferredTools("anthropic-api", "claude-haiku-4-5")).toBe(false);
    expect(supportsAnthropicDeferredTools("openrouter-api", "anthropic/claude-opus-5")).toBe(false);
  });

  test("composeLeadRequest emits beta header, defer_loading, tool_addition system message, and tail breakpoint before stepBudget", () => {
    const tools = [
      { name: "find_tools", description: "find", inputSchema: { type: "object" } },
      { name: "get_flows", description: "flows", inputSchema: { type: "object" } },
    ];
    const req = composeLeadRequest({
      provider: "anthropic-api",
      model: "claude-opus-5",
      key: "sk-test",
      system: "sys",
      dataDocument: "{}",
      tools,
      cache: { coreTools: 1 },
      deferredTools: new Set(["get_flows"]),
      stepBudget: "[Step 2/8 · 200s left · 09:30 PST]",
      history: [
        { role: "operator", text: "what flows?" },
        { role: "assistant", text: "", calls: [{ id: "c1", name: "find_tools", args: { query: "flows" } }] },
        { role: "tool", callId: "c1", name: "find_tools", result: '{"found":["get_flows"]}' },
        { role: "tool_addition", tools: ["get_flows"] },
      ],
    });
    expect(req.headers["anthropic-beta"]).toBe(ANTHROPIC_MID_CONVERSATION_TOOL_CHANGES_BETA);
    const body = JSON.parse(req.body) as {
      tools: { name: string; defer_loading?: boolean; cache_control?: unknown }[];
      messages: { role: string; content: Record<string, unknown>[] }[];
    };
    expect(body.tools[0]!.defer_loading).toBeUndefined();
    // The mark sits on the last tool that isn't deferred: the API answers 400 to one on a deferred tool.
    expect(body.tools[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools[1]!.defer_loading).toBe(true);
    expect(body.tools[1]!.cache_control).toBeUndefined();
    // Trailing tool_result gets the cache breakpoint, stepBudget rides after it, and system tool_addition follows.
    const toolMsg = body.messages[2]!;
    expect(toolMsg.role).toBe("user");
    expect(toolMsg.content[0]).toMatchObject({ type: "tool_result", tool_use_id: "c1", cache_control: { type: "ephemeral" } });
    expect(toolMsg.content[1]).toEqual({ type: "text", text: "[Step 2/8 · 200s left · 09:30 PST]" });
    const sysMsg = body.messages[3]!;
    expect(sysMsg).toEqual({
      role: "system",
      content: [{ type: "tool_addition", tool: { type: "tool_reference", name: "get_flows" } }],
    });
  });

  test("composeLeadRequest renders data_delta on Anthropic and OpenRouter while preserving DATA anchor and 4-breakpoint cap", () => {
    const tools = [{ name: "list_tasks", description: "List tasks.", inputSchema: { type: "object", properties: {} } }];
    const history = [
      { role: "operator" as const, text: "turn 1" },
      { role: "assistant" as const, text: "done", calls: [] },
      { role: "operator" as const, text: "turn 2" },
      { role: "data_delta" as const, document: '{"deltaVersion":1,"needsYou":{"removed":["t-1"]}}' },
    ];
    const anthReq = composeLeadRequest({
      provider: "anthropic-api",
      model: "claude-sonnet-5",
      key: "sk-ant-test",
      system: "Lead contract.",
      dataDocument: '{"snapshotVersion":3}',
      dataAnchor: 0,
      history,
      tools,
      cache: { coreTools: 1 },
      stepBudget: "[Step 1/8 · 240s left · 09:30 PST]",
    });
    const anthBody = JSON.parse(anthReq.body) as {
      system: { cache_control?: unknown }[];
      tools: { cache_control?: unknown }[];
      messages: { role: string; content: { type: string; text?: string; cache_control?: unknown }[] }[];
    };
    // Full DATA stays anchored at message 0; message 3 carries DATA DELTA with the tail breakpoint + stepBudget after it.
    expect(anthBody.messages[0]!.content[1]!.text).toContain("DATA:\n{\"snapshotVersion\":3}");
    expect(anthBody.messages[3]!.content).toEqual([
      {
        type: "text",
        text: expect.stringContaining('DATA DELTA:\n{"deltaVersion":1,"needsYou":{"removed":["t-1"]}}'),
        cache_control: { type: "ephemeral" },
      },
      { type: "text", text: "[Step 1/8 · 240s left · 09:30 PST]" },
    ]);
    // Count every cache_control across system + tools + messages: must stay <= 4 (Anthropic API limit).
    const breakpoints = [
      ...anthBody.system.filter(b => b.cache_control !== undefined),
      ...anthBody.tools.filter(t => t.cache_control !== undefined),
      ...anthBody.messages.flatMap(m => m.content.filter(b => b.cache_control !== undefined)),
    ];
    expect(breakpoints).toHaveLength(4);

    // OpenRouter Anthropic model renders data_delta with tail cache_control and stepBudget too.
    const orReq = composeLeadRequest({
      provider: "openrouter-api",
      model: "anthropic/claude-sonnet-5",
      key: "sk-or-test",
      system: "Lead contract.",
      dataDocument: '{"snapshotVersion":3}',
      dataAnchor: 0,
      history,
      tools,
      cache: { coreTools: 1 },
      stepBudget: "[Step 1/8 · 240s left · 09:30 PST]",
    });
    const orBody = JSON.parse(orReq.body) as {
      messages: { role: string; content: unknown }[];
    };
    expect(orBody.messages.at(-1)).toEqual({
      role: "user",
      content: [
        {
          type: "text",
          text: expect.stringContaining('DATA DELTA:\n{"deltaVersion":1,"needsYou":{"removed":["t-1"]}}'),
          cache_control: { type: "ephemeral" },
        },
        { type: "text", text: "[Step 1/8 · 240s left · 09:30 PST]" },
      ],
    });
  });

  test.each(["anthropic-api", "openrouter-api"] as const)("a single request without a budget on %s", provider => {
    const model = provider === "anthropic-api" ? "claude-opus-5-5" : "anthropic/claude-opus-5.5";
    const input = { provider, model, key: "k", system: "sys", dataDocument: "{}", tools: [], cache: { coreTools: 0 } };
    const message = { role: "operator" as const, text: "Look at this task now." };
    const body = composeLeadRequest({ ...input, history: [message] }).body;
    expect(composeLeadRequest({ ...input, history: [{ ...message, stepBudget: "" }] }).body).toBe(body);
    expect(composeLeadRequest({ ...input, history: [message], stepBudget: "" }).body).toBe(body);
  });

  test("composeLeadRequest keeps earlier step stamps byte-identical across steps 1–3 on Anthropic and OpenRouter while preserving caching", () => {
    const tools = [
      { name: "find_tools", description: "find", inputSchema: { type: "object" } },
      { name: "get_flows", description: "flows", inputSchema: { type: "object" } },
    ];
    type MsgBlock = Record<string, unknown>;
    type ReqBody = {
      system?: MsgBlock[];
      tools: MsgBlock[];
      messages: { role: string; content: MsgBlock[] | string }[];
    };
    const stripCache = (msgs: ReqBody["messages"]) =>
      msgs.map(m => ({
        role: m.role,
        content: Array.isArray(m.content)
          ? m.content.map(b => {
              const copy = { ...b };
              delete copy["cache_control"];
              return copy;
            })
          : m.content,
      }));

    for (const provider of ["anthropic-api", "openrouter-api"] as const) {
      const model = provider === "anthropic-api" ? "claude-opus-5-5" : "anthropic/claude-opus-5.5";
      const history: LeadHistoryMessage[] = [{ role: "operator", text: "what flows?" }];
      attachLeadStepBudget(history, "[Step 1/8 · 240s left · 09:30 PST]");
      const step1 = JSON.parse(composeLeadRequest({
        provider, model, key: "k", system: "sys", dataDocument: "{}",
        tools, cache: { coreTools: 1 },
        ...(provider === "anthropic-api" ? { deferredTools: new Set(["get_flows"]) } : {}),
        history,
      }).body) as ReqBody;

      history.push(
        {
          role: "assistant",
          text: "Looking.",
          calls: [{ id: "c1", name: "find_tools", args: { query: "flows" } }],
          blocks: [
            { type: "thinking", thinking: "Find flow tools.", signature: "sig-1" },
            { type: "text", text: "Looking." },
            { type: "tool_use", id: "c1", name: "find_tools", input: { query: "flows" } },
          ],
        },
        { role: "tool", callId: "c1", name: "find_tools", result: '{"found":["get_flows"]}' },
        { role: "tool_addition", tools: ["get_flows"] },
      );
      attachLeadStepBudget(history, "[Step 2/8 · 200s left · 09:31 PST]");
      const step2 = JSON.parse(composeLeadRequest({
        provider, model, key: "k", system: "sys", dataDocument: "{}",
        tools, cache: { coreTools: 1 },
        ...(provider === "anthropic-api" ? { deferredTools: new Set(["get_flows"]) } : {}),
        history,
      }).body) as ReqBody;

      history.push(
        {
          role: "assistant",
          text: "",
          calls: [{ id: "c2", name: "get_flows", args: {} }],
          blocks: [
            { type: "thinking", thinking: "Read flows.", signature: "sig-2" },
            { type: "tool_use", id: "c2", name: "get_flows", input: {} },
          ],
        },
        { role: "tool", callId: "c2", name: "get_flows", result: '{"flows":[]}' },
      );
      attachLeadStepBudget(history, "[Step 3/8 · 160s left · 09:32 PST]");
      const step3 = JSON.parse(composeLeadRequest({
        provider, model, key: "k", system: "sys", dataDocument: "{}",
        tools, cache: { coreTools: 1 },
        ...(provider === "anthropic-api" ? { deferredTools: new Set(["get_flows"]) } : {}),
        history,
      }).body) as ReqBody;

      expect(JSON.stringify(stripCache(step2.messages.slice(0, step1.messages.length)))).toBe(JSON.stringify(stripCache(step1.messages)));
      expect(JSON.stringify(stripCache(step3.messages.slice(0, step2.messages.length)))).toBe(JSON.stringify(stripCache(step2.messages)));
      // Without caching, earlier messages are strictly byte-identical with zero fields stripped.
      const uncached1 = JSON.parse(composeLeadRequest({ provider, model, key: "k", system: "sys", dataDocument: "{}", tools, history: history.slice(0, 1) }).body) as ReqBody;
      const uncached2 = JSON.parse(composeLeadRequest({ provider, model, key: "k", system: "sys", dataDocument: "{}", tools, history: history.slice(0, 4) }).body) as ReqBody;
      const uncached3 = JSON.parse(composeLeadRequest({ provider, model, key: "k", system: "sys", dataDocument: "{}", tools, history }).body) as ReqBody;
      expect(JSON.stringify(uncached2.messages.slice(0, uncached1.messages.length))).toBe(JSON.stringify(uncached1.messages));
      expect(JSON.stringify(uncached3.messages.slice(0, uncached2.messages.length))).toBe(JSON.stringify(uncached2.messages));

      // Cache breakpoints stay at 4 per step on cached Anthropic/OpenRouter-Anthropic requests.
      for (const req of [step1, step2, step3]) {
        const systemBp = Array.isArray(req.system) ? req.system.filter(b => b["cache_control"] !== undefined) : [];
        const toolBp = req.tools.filter(t => t["cache_control"] !== undefined);
        const msgBp = req.messages.flatMap(m => (Array.isArray(m.content) ? m.content.filter(b => b["cache_control"] !== undefined) : []));
        expect(systemBp.length + toolBp.length + msgBp.length).toBe(4);
      }
    }
  });

  test("composeLeadRequest sends output_config.effort on supported direct Anthropic models and omits it elsewhere", () => {
    expect(supportsAnthropicEffort("anthropic-api", "claude-opus-5-5")).toBe(true);
    expect(supportsAnthropicEffort("anthropic-api", "claude-sonnet-5-5")).toBe(true);
    expect(supportsAnthropicEffort("anthropic-api", "claude-opus-5-6")).toBe(true);
    expect(supportsAnthropicEffort("anthropic-api", "claude-sonnet-5-6")).toBe(true);
    expect(supportsAnthropicEffort("anthropic-api", "claude-haiku-5-5")).toBe(true);
    expect(supportsAnthropicEffort("anthropic-api", "claude-fable-5-2")).toBe(true);
    expect(supportsAnthropicEffort("anthropic-api", "claude-haiku-4-5")).toBe(false);
    expect(supportsAnthropicEffort("anthropic-api", "claude-3-opus-20240229")).toBe(false);
    expect(supportsAnthropicEffort("openrouter-api", "anthropic/claude-opus-5.5")).toBe(false);

    const supported = composeLeadRequest({
      provider: "anthropic-api", model: "claude-sonnet-5-5", key: "k", system: "s", dataDocument: "{}",
      history: [{ role: "operator", text: "hi" }], tools: [], effort: "low",
    });
    expect(supported.effortSent).toBe("low");
    expect((JSON.parse(supported.body) as { output_config?: unknown }).output_config).toEqual({ effort: "low" });

    const unsupported = composeLeadRequest({
      provider: "anthropic-api", model: "claude-haiku-4-5", key: "k", system: "s", dataDocument: "{}",
      history: [{ role: "operator", text: "hi" }], tools: [], effort: "high",
    });
    expect(unsupported.effortSent).toBeNull();
    expect((JSON.parse(unsupported.body) as { output_config?: unknown }).output_config).toBeUndefined();

    const orReq = composeLeadRequest({
      provider: "openrouter-api", model: "anthropic/claude-sonnet-5", key: "k", system: "s", dataDocument: "{}",
      history: [{ role: "operator", text: "hi" }], tools: [], effort: "low",
    });
    expect(orReq.effortSent).toBeNull();
    expect((JSON.parse(orReq.body) as { output_config?: unknown }).output_config).toBeUndefined();
  });

  test("parseLeadProviderWrapper and parseProviderWrapper read halted stop_reason / finish_reason values without losing usage", () => {
    for (const content of [[], [
      { type: "thinking", thinking: "discard", signature: "sig" },
      { type: "text", text: "looks complete" },
      { type: "tool_use", id: "one", name: "recap", input: {} },
    ]]) {
      const bytes = Buffer.from(JSON.stringify({ type: "message", stop_reason: "schema_enforcement_failed", content,
        usage: { input_tokens: 80, output_tokens: 12 } }));
      const stopped = { stopReason: "schema_enforcement_failed", text: "", tokensIn: 80, tokensOut: 12 };
      expect(parseLeadProviderWrapper("anthropic-api", bytes)).toMatchObject({ ok: true, answer: { ...stopped, calls: [] } });
      expect(parseProviderWrapper("anthropic-api", bytes)).toMatchObject({ ok: true, answer: stopped });
    }
    for (const reason of [{ finish_reason: "schema_enforcement_failed" }, { finish_reason: "tool_calls", native_finish_reason: "schema_enforcement_failed" }]) {
      const bytes = Buffer.from(JSON.stringify({ choices: [{ ...reason, message: { content: "looks complete",
        tool_calls: [{ id: "one", function: { name: "recap", arguments: "{}" } }] } }], usage: { prompt_tokens: 80, completion_tokens: 12 } }));
      const stopped = { stopReason: "schema_enforcement_failed", text: "", tokensIn: 80, tokensOut: 12 };
      expect(parseLeadProviderWrapper("openrouter-api", bytes)).toMatchObject({ ok: true, answer: { ...stopped, calls: [] } });
      expect(parseProviderWrapper("openrouter-api", bytes)).toMatchObject({ ok: true, answer: stopped });
    }
    // Lead wrapper (Anthropic): max_tokens with thinking-only or partial text or truncated tool_use; refusal with [] or partial text.
    expect(parseLeadProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message", stop_reason: "max_tokens",
      content: [{ type: "thinking", thinking: "long thought", signature: "sig" }],
      usage: { input_tokens: 100, output_tokens: 8_192 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "max_tokens", text: "", calls: [], tokensIn: 100, tokensOut: 8_192 } });
    expect(parseLeadProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message", stop_reason: "refusal",
      content: [],
      usage: { input_tokens: 80, output_tokens: 0 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "refusal", text: "", calls: [], tokensIn: 80, tokensOut: 0 } });
    expect(parseLeadProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message", stop_reason: "refusal",
      content: [{ type: "text", text: "partial refusal text" }],
      usage: { input_tokens: 80, output_tokens: 12 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "refusal", text: "", calls: [], tokensIn: 80, tokensOut: 12 } });
    expect(parseLeadProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message", stop_reason: 42,
      content: [{ type: "text", text: "ok" }],
      usage: { input_tokens: 10, output_tokens: 1 },
    })))).toMatchObject({ ok: false, problem: "bad-stop-reason" });

    const omitted = parseLeadProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      choices: [{ message: { content: null, tool_calls: [
        { id: "a", function: { name: "recap" } }, { id: "b", type: "function", function: { name: "list_repos" } },
        { id: "c", function: { name: "recap", arguments: null } }, { id: "d", type: "other", function: { name: "recap" } },
      ] } }], usage: { prompt_tokens: 10, completion_tokens: 10 },
    })));
    expect(omitted.ok && omitted.answer.calls).toEqual([
      { id: "a", name: "recap", args: {} }, { id: "b", name: "list_repos", args: {} },
      expect.objectContaining({ refusal: expect.any(String) }), expect.objectContaining({ refusal: expect.any(String) }),
    ]);

    // Lead wrapper (OpenRouter): length -> max_tokens; content_filter / message.refusal -> refusal.
    expect(parseLeadProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      choices: [{ finish_reason: "length", message: { content: "cut off", tool_calls: [{ id: "c1", function: { name: "recap", arguments: "{broken" } }] } }],
      usage: { prompt_tokens: 50, completion_tokens: 500 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "max_tokens", calls: [], tokensIn: 50, tokensOut: 500 } });
    expect(parseLeadProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      choices: [{ finish_reason: "content_filter", message: { content: "partial" } }],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "refusal", text: "", calls: [] } });
    expect(parseLeadProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: null, refusal: "Policy declined." } }],
      usage: { prompt_tokens: 50, completion_tokens: 10 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "refusal", text: "", calls: [] } });

    // Fleet chat wrapper (Anthropic + OpenRouter): max_tokens & refusal parsed cleanly with usage while tool_use stays refused.
    expect(parseProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message", stop_reason: "max_tokens",
      content: [{ type: "text", text: "{\"chatEnvelope\":1,\"reply\":\"cut" }],
      usage: { input_tokens: 40, output_tokens: 8_192 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "max_tokens", tokensIn: 40, tokensOut: 8_192 } });
    expect(parseProviderWrapper("anthropic-api", Buffer.from(JSON.stringify({
      type: "message", stop_reason: "refusal",
      content: [],
      usage: { input_tokens: 40, output_tokens: 0 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "refusal", text: "", tokensIn: 40, tokensOut: 0 } });
    expect(parseProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      choices: [{ finish_reason: "length", message: { content: "cut" } }],
      usage: { prompt_tokens: 30, completion_tokens: 500 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "max_tokens", tokensIn: 30, tokensOut: 500 } });
    expect(parseProviderWrapper("openrouter-api", Buffer.from(JSON.stringify({
      choices: [{ finish_reason: "content_filter", message: { content: "partial" } }],
      usage: { prompt_tokens: 30, completion_tokens: 5 },
    })))).toMatchObject({ ok: true, answer: { stopReason: "refusal", text: "" } });
  });

  test("rm-158: per-message stepBudget appends only to new turns so earlier messages stay byte-identical (preserving thinking replay)", () => {
    const tools = [{ name: "list_repos", description: "List repos.", inputSchema: { type: "object", properties: {} } }];
    const step1Stamp = "[Step 1/8 · 0s elapsed · 240s left · $10.00 budget left · 09:30 PST]";
    const step2Stamp = "[Step 2/8 · 35s elapsed · 205s left · $9.95 budget left · 09:30 PST]";
    const step3Stamp = "[Step 3/8 · 70s elapsed · 170s left · $9.90 budget left · 09:31 PST]";

    const thinking1 = { type: "thinking" as const, thinking: "Check repos first.", signature: "sig-step-1" };
    const redacted1 = { type: "redacted_thinking" as const, data: "opaque-1" };
    const toolUse1 = { type: "tool_use" as const, id: "c1", name: "list_repos", input: {} };
    const thinking2 = { type: "thinking" as const, thinking: "Now check again.", signature: "sig-step-2" };
    const toolUse2 = { type: "tool_use" as const, id: "c2", name: "list_repos", input: {} };

    const h1 = [{ role: "operator" as const, text: "What repos?", stepBudget: step1Stamp }];
    const h2 = [
      ...h1,
      { role: "assistant" as const, text: "", calls: [{ id: "c1", name: "list_repos", args: {} }], blocks: [thinking1, redacted1, toolUse1] },
      { role: "tool" as const, callId: "c1", name: "list_repos", result: '{"repos":["r1"]}', stepBudget: step2Stamp },
    ];
    const h3 = [
      ...h2,
      { role: "assistant" as const, text: "", calls: [{ id: "c2", name: "list_repos", args: {} }], blocks: [thinking2, toolUse2] },
      { role: "tool" as const, callId: "c2", name: "list_repos", result: '{"repos":["r1","r2"]}', stepBudget: step3Stamp },
    ];

    // 1. Direct Anthropic uncached: earlier messages are literally 100% byte-identical across steps 1 -> 2 -> 3.
    const anthUncached = [h1, h2, h3].map(history =>
      JSON.parse(composeLeadRequest({
        provider: "anthropic-api",
        model: "claude-sonnet-5",
        key: "sk-ant-test",
        system: "Lead contract.",
        dataDocument: '{"v":1}',
        dataAnchor: 0,
        history,
        tools,
      }).body) as { messages: unknown[] },
    );
    expect(JSON.stringify(anthUncached[1]!.messages[0])).toBe(JSON.stringify(anthUncached[0]!.messages[0]));
    expect(JSON.stringify(anthUncached[2]!.messages.slice(0, 3))).toBe(JSON.stringify(anthUncached[1]!.messages.slice(0, 3)));
    expect(JSON.stringify(anthUncached[2]!.messages[0])).toContain(step1Stamp);
    expect(JSON.stringify(anthUncached[2]!.messages[2])).toContain(step2Stamp);
    expect(JSON.stringify(anthUncached[2]!.messages[4])).toContain(step3Stamp);

    // 2. Direct Anthropic cached: content blocks (ignoring moving tail cache_control) stay 100% byte-identical,
    //    messages[0..1] are literally byte-identical from step 2 -> step 3, and cache_control stays <= 4.
    const stripCache = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(stripCache);
      if (typeof v === "object" && v !== null) {
        const out: Record<string, unknown> = {};
        for (const [k, val] of Object.entries(v)) if (k !== "cache_control") out[k] = stripCache(val);
        return out;
      }
      return v;
    };
    const anthCached = [h1, h2, h3].map(history =>
      JSON.parse(composeLeadRequest({
        provider: "anthropic-api",
        model: "claude-sonnet-5",
        key: "sk-ant-test",
        system: "Lead contract.",
        dataDocument: '{"v":1}',
        dataAnchor: 0,
        history,
        tools,
        cache: { coreTools: 1 },
      }).body) as { system: { cache_control?: unknown }[]; tools: { cache_control?: unknown }[]; messages: { content: { cache_control?: unknown }[] }[] },
    );
    expect(JSON.stringify(stripCache(anthCached[1]!.messages[0]))).toBe(JSON.stringify(stripCache(anthCached[0]!.messages[0])));
    expect(JSON.stringify(stripCache(anthCached[2]!.messages.slice(0, 3)))).toBe(JSON.stringify(stripCache(anthCached[1]!.messages.slice(0, 3))));
    expect(JSON.stringify(anthCached[2]!.messages.slice(0, 2))).toBe(JSON.stringify(anthCached[1]!.messages.slice(0, 2)));
    for (const body of anthCached) {
      const bp = [
        ...body.system.filter(b => b.cache_control !== undefined),
        ...body.tools.filter(t => t.cache_control !== undefined),
        ...body.messages.flatMap(m => m.content.filter(b => b.cache_control !== undefined)),
      ];
      expect(bp.length).toBeLessThanOrEqual(4);
    }

    // 3. OpenRouter uncached: earlier messages stay literally 100% byte-identical across steps 1 -> 2 -> 3.
    const orUncached = [h1, h2, h3].map(history =>
      JSON.parse(composeLeadRequest({
        provider: "openrouter-api",
        model: "openai/gpt-5.2",
        key: "sk-or-test",
        system: "Lead contract.",
        dataDocument: '{"v":1}',
        dataAnchor: 0,
        history,
        tools,
      }).body) as { messages: unknown[] },
    );
    // messages[0] is system; messages[1] is step 1 operator, messages[2..3] are step 2 assistant+tool.
    expect(JSON.stringify(orUncached[1]!.messages.slice(0, 2))).toBe(JSON.stringify(orUncached[0]!.messages.slice(0, 2)));
    expect(JSON.stringify(orUncached[2]!.messages.slice(0, 4))).toBe(JSON.stringify(orUncached[1]!.messages.slice(0, 4)));
  });
});
