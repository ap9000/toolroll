import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { adapterFor } from "./provider.js";
import { ACP_LINE_CAP, acpParse, createAcpConversation, permissionAnswer, type AcpConversation } from "./acp-client.js";

// Real transcripts, recorded 2026-10-19 (docs/plans/acp-adapter.md § Evidence).
const opencode = JSON.parse(readFileSync(new URL("./fixtures/acp/opencode-1.18.18.json", import.meta.url), "utf8")) as Record<string, any>;
const gemini = JSON.parse(readFileSync(new URL("./fixtures/acp/gemini-0.60.0.json", import.meta.url), "utf8")) as Record<string, any>;

const OPENCODE = { name: "OpenCode", version: "1.18.18" };
const GEMINI = { name: "gemini-cli", version: "0.60.0" };

type Sent = { id?: number; method?: string; params?: any; result?: any; error?: any };
const sent = (lines: string[]): Sent[] => lines.map(one => JSON.parse(one) as Sent);
const answer = (id: number | undefined, result: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result });
const failWith = (id: number | undefined, error: unknown) => JSON.stringify({ jsonrpc: "2.0", id, error });
const update = (sessionId: string, body: unknown) => JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: body } });

/** Drive a conversation through the handshake with the recorded answers; returns the prompt request. */
function handshake(conversation: AcpConversation, fixture: Record<string, any>, modelAnswer: unknown = fixture["set_config_option"] ?? {}): Sent {
  const [init] = sent(conversation.start());
  expect(init).toMatchObject({ method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } } });
  const [open] = sent(conversation.receive(answer(init!.id, fixture["initialize"])).send);
  expect(open).toMatchObject({ method: "session/new", params: { cwd: "<work>", mcpServers: [] } });
  const [choose] = sent(conversation.receive(answer(open!.id, fixture["session/new"])).send);
  const [prompt] = sent(conversation.receive(answer(choose!.id, modelAnswer)).send);
  return prompt!;
}

describe("the ACP conversation, against real agents", () => {
  test("OpenCode: handshake, the model chosen by config option and seen current, the brief sent, the steps streamed", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "Build the thing.", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const prompt = handshake(conversation, opencode);
    expect(conversation.mechanism()).toBe("config-option");
    expect(conversation.offered()).toContain("opencode/big-pickle");
    expect(prompt).toMatchObject({ method: "session/prompt", params: { sessionId: opencode["sessionId"], prompt: [{ type: "text", text: "Build the thing." }] } });
    const live = opencode["updates"].flatMap((one: unknown) => conversation.receive(update(opencode["sessionId"], one)).live);
    expect(live.map((one: any) => one.sessionUpdate)).toEqual(opencode["updates"].map((one: any) => one.sessionUpdate));
    expect(conversation.phase()).toBe("prompt");
    // The recorded turn stalled here: no answer, no success — whatever the exit code.
    const stalled = acpParse(conversation.retained());
    expect(stalled).toMatchObject({ sessionId: opencode["sessionId"], initObserved: true, promptConsumed: false, terminal: null, protocolError: null });
    conversation.receive(update(opencode["sessionId"], { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: " } }));
    conversation.receive(update(opencode["sessionId"], { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "made done.txt." } }));
    conversation.receive(answer(prompt.id, { stopReason: "end_turn" }));
    expect(acpParse(conversation.retained())).toMatchObject({ promptConsumed: true, terminal: null, finalMessage: "Done: made done.txt.", protocolError: null });
    // OpenCode offers session/close.
    const [close] = sent(conversation.close());
    expect(close).toMatchObject({ method: "session/close", params: { sessionId: opencode["sessionId"] } });
    expect(conversation.closeAnswered()).toBe(false);
    conversation.receive(answer(close!.id, {}));
    expect(conversation.closeAnswered()).toBe(true);
  });

  test("OpenCode: a model it doesn't offer is never set and no prompt is sent; a refused or unechoed choice stops it too", () => {
    const unknown = createAcpConversation({ cwd: "<work>", prompt: "x", model: "nope/not-a-model", expect: OPENCODE });
    const [init] = sent(unknown.start());
    const [open] = sent(unknown.receive(answer(init!.id, opencode["initialize"])).send);
    expect(unknown.receive(answer(open!.id, opencode["session/new"])).send).toEqual([]);
    expect(unknown.failure()).toMatchObject({ kind: "model-unavailable" });

    const refused = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const [i2] = sent(refused.start());
    const [o2] = sent(refused.receive(answer(i2!.id, opencode["initialize"])).send);
    const [c2] = sent(refused.receive(answer(o2!.id, opencode["session/new"])).send);
    expect(refused.receive(failWith(c2!.id, opencode["set_config_option_unknown"])).send).toEqual([]);
    expect(refused.failure()).toMatchObject({ kind: "model-unavailable" });

    // The agent answers but leaves a different model current.
    const unechoed = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const wrong = JSON.parse(JSON.stringify(opencode["set_config_option"]));
    wrong.configOptions[0].currentValue = "opencode/big-pickle";
    const [i3] = sent(unechoed.start());
    const [o3] = sent(unechoed.receive(answer(i3!.id, opencode["initialize"])).send);
    const [c3] = sent(unechoed.receive(answer(o3!.id, opencode["session/new"])).send);
    expect(unechoed.receive(answer(c3!.id, wrong)).send).toEqual([]);
    expect(unechoed.failure()).toMatchObject({ kind: "model-unavailable" });
    expect(acpParse(unechoed.retained())).toMatchObject({ promptConsumed: false, terminal: { failed: true, code: "model-unavailable" } });
  });

  test("words and tools before the prompt are never shown as this turn's: only an answer proves the brief arrived", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const [init] = sent(conversation.start());
    const [open] = sent(conversation.receive(answer(init!.id, opencode["initialize"])).send);
    const [choose] = sent(conversation.receive(answer(open!.id, opencode["session/new"])).send);
    const words = update(opencode["sessionId"], { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Welcome." } });
    const tool = update(opencode["sessionId"], { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read" });
    expect([words, tool].flatMap(one => conversation.receive(one).live)).toEqual([]);
    conversation.receive(answer(choose!.id, opencode["set_config_option"]));
    expect(conversation.phase()).toBe("prompt");
    expect([words, tool].flatMap(one => conversation.receive(one).live)).toHaveLength(2);
  });

  test("Gemini: an agent that can only set_model (nothing to observe) is refused before any prompt", () => {
    const model = gemini["session/new"].models.availableModels[1].modelId as string;
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model, expect: GEMINI });
    const [init] = sent(conversation.start());
    const [open] = sent(conversation.receive(answer(init!.id, gemini["initialize"])).send);
    expect(conversation.receive(answer(open!.id, gemini["session/new"])).send).toEqual([]);
    expect(conversation.mechanism()).toBe("set-model");
    expect(conversation.failure()).toMatchObject({ kind: "model-unavailable" });
  });

  test("Gemini's real quota error, answering a prompt, is a failed terminal — never success", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const prompt = handshake(conversation, opencode);
    conversation.receive(failWith(prompt.id, gemini["promptError"]));
    expect(conversation.phase()).toBe("ended");
    const parsed = acpParse(conversation.retained());
    expect(parsed).toMatchObject({ promptConsumed: false, terminal: { failed: true, code: "rpc:429" } });
    expect(parsed.diagnostic).toMatch(/exceeded your current quota/);
  });
});

describe("the ACP conversation fails closed", () => {
  const ready = (): { conversation: AcpConversation; prompt: Sent } => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    return { conversation, prompt: handshake(conversation, opencode) };
  };
  const sid = opencode["sessionId"] as string;

  test("an agent that is not the checked one is stopped before a session opens", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "m", expect: { name: "OpenCode", version: "1.18.19" } });
    const [init] = sent(conversation.start());
    expect(conversation.receive(answer(init!.id, opencode["initialize"])).send).toEqual([]);
    expect(conversation.failure()).toMatchObject({ kind: "identity" });
    const nameless = createAcpConversation({ cwd: "<work>", prompt: "x", model: "m", expect: null });
    const [i2] = sent(nameless.start());
    nameless.receive(answer(i2!.id, { ...opencode["initialize"], agentInfo: undefined }));
    expect(nameless.failure()).toMatchObject({ kind: "identity" });
    const v2 = createAcpConversation({ cwd: "<work>", prompt: "x", model: "m", expect: null });
    const [i3] = sent(v2.start());
    v2.receive(answer(i3!.id, { ...opencode["initialize"], protocolVersion: 2 }));
    expect(v2.failure()).toMatchObject({ kind: "protocol" });
  });

  test("updates alone — and exit — never make a success", () => {
    const { conversation } = ready();
    conversation.receive(update(sid, opencode["updates"][0]));
    expect(acpParse(conversation.retained())).toMatchObject({ promptConsumed: false, terminal: null });
  });

  test("every stop reason but end_turn fails; an unknown or missing one is a protocol failure", () => {
    for (const stopReason of ["max_tokens", "max_turn_requests", "refusal", "cancelled"]) {
      const { conversation, prompt } = ready();
      conversation.receive(answer(prompt.id, { stopReason }));
      expect(acpParse(conversation.retained())).toMatchObject({ promptConsumed: false, terminal: { failed: true, code: stopReason } });
    }
    for (const result of [{ stopReason: "done" }, {}, { stopReason: 1 }]) {
      const { conversation, prompt } = ready();
      conversation.receive(answer(prompt.id, result));
      expect(acpParse(conversation.retained())).toMatchObject({ promptConsumed: false, protocolError: expect.stringMatching(/protocol/) });
    }
  });

  test("malformed, oversized and non-JSON-RPC lines are protocol failures", () => {
    // The cap is in bytes: a line of three-byte characters under the cap in characters is still over it.
    for (const bad of ["{not json", JSON.stringify({ id: 1, result: {} }), JSON.stringify([1]), `"${"x".repeat(ACP_LINE_CAP)}"`, `"${"€".repeat(400_000)}"`]) {
      const { conversation } = ready();
      conversation.receive(bad);
      expect(conversation.failure()).toMatchObject({ kind: "protocol" });
      expect(acpParse(conversation.retained()).protocolError).not.toBeNull();
      const live = ready();
      live.conversation.receive(answer(live.prompt.id, { stopReason: "end_turn" }));
      live.conversation.receive(bad);
      expect(live.conversation.failure()).toMatchObject({ kind: "protocol" });
      const exited = ready();
      exited.conversation.receive(answer(exited.prompt.id, { stopReason: "end_turn" }));
      exited.conversation.receive(bad, true);
      expect(acpParse(exited.conversation.retained())).toMatchObject({ promptConsumed: true, protocolError: null });
    }
  });

  test("a response nobody asked for, a second answer, or one with both result and error fails", () => {
    // An answer to our prompt must name its id exactly: 4.0000000000000001 is not 4.
    const rounded = ready();
    rounded.conversation.receive(`{"jsonrpc":"2.0","id":4.0000000000000001,"result":{"stopReason":"end_turn"}}`);
    expect(acpParse(rounded.conversation.retained())).toMatchObject({ promptConsumed: false });
    expect(rounded.conversation.failure()).toMatchObject({ kind: "protocol" });
    const stray = ready();
    stray.conversation.receive(answer(999, {}));
    expect(stray.conversation.failure()).toMatchObject({ kind: "protocol" });

    const twice = ready();
    twice.conversation.receive(answer(twice.prompt.id, { stopReason: "end_turn" }));
    twice.conversation.receive(answer(twice.prompt.id, { stopReason: "end_turn" }));
    expect(acpParse(twice.conversation.retained())).toMatchObject({ promptConsumed: false });
    expect(twice.conversation.failure()).toMatchObject({ kind: "protocol" });

    for (const exited of [false, true]) {
      const { conversation, prompt } = ready();
      conversation.receive(answer(prompt.id, { stopReason: "end_turn" }));
      conversation.receive(answer(prompt.id, { stopReason: "refusal" }), exited);
      expect(conversation.failure()).toMatchObject({ kind: "protocol" });
      const live = ready();
      live.conversation.receive(answer(live.prompt.id, { stopReason: "end_turn" }));
      const [close] = sent(live.conversation.close());
      live.conversation.receive(answer(close!.id, "bad"), exited);
      expect(live.conversation.failure()).toMatchObject({ kind: "protocol" });
    }

    for (const error of [{ code: 1, message: "x" }, null, { code: "1", message: "x" }]) {
      const both = ready();
      both.conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: both.prompt.id, result: { stopReason: "end_turn" }, error }));
      expect(acpParse(both.conversation.retained())).toMatchObject({ promptConsumed: false });
      expect(both.conversation.failure()).toMatchObject({ kind: "protocol" });
    }
    const malformed = ready();
    malformed.conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: malformed.prompt.id, error: { message: "no code" } }));
    expect(malformed.conversation.failure()).toMatchObject({ kind: "protocol" });
  });

  test("an update or permission request for another session fails", () => {
    const other = ready();
    other.conversation.receive(update("ses_someone_else", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } }));
    expect(other.conversation.failure()).toMatchObject({ kind: "protocol" });
    const asking = ready();
    asking.conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/request_permission", params: { sessionId: "nope", options: [] } }));
    expect(asking.conversation.failure()).toMatchObject({ kind: "protocol" });
    // Any notification naming another session, and an update with no kind, fail too.
    const stranger = ready();
    stranger.conversation.receive(JSON.stringify({ jsonrpc: "2.0", method: "session/something_new", params: { sessionId: "ses_other" } }));
    expect(stranger.conversation.failure()).toMatchObject({ kind: "protocol" });
    for (const body of [
      {}, { sessionUpdate: 3 }, { sessionUpdate: "tool_call" }, { sessionUpdate: "tool_call_update" }, { sessionUpdate: "agent_message_chunk", content: "hi" },
      { sessionUpdate: "agent_message_chunk", content: { type: "text" } },
      { sessionUpdate: "plan", entries: [{ content: 1 }] },
      { sessionUpdate: "tool_call", toolCallId: "t", title: "x", kind: "teleport" },
      { sessionUpdate: "tool_call_update", toolCallId: "t", status: "done" },
      { sessionUpdate: "tool_call_update", toolCallId: "t", locations: [{ line: 3 }] },
      { sessionUpdate: "tool_call_update", toolCallId: "t", content: [{ type: "content", content: { type: "text" } }] },
      { sessionUpdate: "agent_message_chunk", content: { type: "resource", resource: { uri: "file:///x" } } },
      { sessionUpdate: "plan", entries: [{ content: "x", priority: "urgent", status: "pending" }] },
      { sessionUpdate: "plan", entries: [{ content: "x", priority: "high", status: "skipped" }] },
      { sessionUpdate: "tool_call_update", toolCallId: "t", locations: [{ path: "/a", line: "3" }] },
      { sessionUpdate: "agent_message_chunk", content: { type: "resource", resource: { uri: "file:///x", text: "t", mimeType: 123 } } },
      { sessionUpdate: "tool_call_update", toolCallId: "t", content: [{ type: "content", content: { type: "resource_link", uri: "file:///x", name: "x", description: 123 } }] },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi", annotations: "x" } },
      { sessionUpdate: "agent_message_chunk", content: { type: "resource_link", uri: "u", name: "n", size: 1.5 } },
    ]) {
      const kindless = ready();
      kindless.conversation.receive(update(sid, body));
      expect(kindless.conversation.failure()).toMatchObject({ kind: "protocol" });
    }
  });

  test("a sign-in the agent wants is its own failure", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "m", expect: OPENCODE });
    const [init] = sent(conversation.start());
    const [open] = sent(conversation.receive(answer(init!.id, opencode["initialize"])).send);
    conversation.receive(failWith(open!.id, { code: -32000, message: "Authentication required" }));
    expect(conversation.failure()).toMatchObject({ kind: "auth-required" });
    expect(acpParse(conversation.retained())).toMatchObject({ initObserved: false, terminal: { code: "auth-required" } });
    const turn = ready();
    turn.conversation.receive(failWith(turn.prompt.id, { code: -32000, message: "x" }));
    expect(acpParse(turn.conversation.retained()).terminal?.code).toBe("auth-required");
    for (const exit of [{ how: "error" }, { how: "kill", timedOut: true }, { how: "self", leftover: true }]) {
      const ended = turn.conversation.retained() + JSON.stringify({ type: "acp.exit", ...exit });
      expect(acpParse(ended).terminal?.code).not.toBe("auth-required");
    }
    const legacy = JSON.stringify({ type: "acp.failure", kind: "auth-required", text: "Authentication required" });
    expect(acpParse(legacy).terminal?.code).toBe("auth-setup");
  });
});

describe("what the plane answers the agent", () => {
  const sid = opencode["sessionId"] as string;
  const ready = () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    handshake(conversation, opencode);
    return conversation;
  };
  const ask = (id: number, options: unknown[]) => JSON.stringify({ jsonrpc: "2.0", id, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t1", title: "rm", kind: "execute" }, options } });

  test("a tool refused while the prompt runs is kept for the gateway (softDenial); a granted one is not", () => {
    const conversation = ready();
    conversation.receive(ask(5, [{ optionId: "once", kind: "allow_once", name: "Once" }]));
    expect(acpParse(conversation.retained()).denied).toEqual([]);
    conversation.receive(ask(6, [{ optionId: "no", kind: "reject_once", name: "No" }]));
    expect(acpParse(conversation.retained()).denied).toEqual(["rm"]);
    expect(adapterFor("opencode").parse(conversation.retained()).deniedTools).toEqual(["rm"]);
    // Only a title's first word is kept: arguments that may carry credentials never reach the run's events.
    conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t2", title: "curl -u alice:demo-pass https://x", kind: "execute" }, options: [{ optionId: "no", kind: "reject_once", name: "No" }] } }));
    expect(conversation.retained()).not.toContain("demo-pass");
    expect(acpParse(conversation.retained()).denied).toEqual(["rm", "curl"]);
  });

  test("a permission request is granted once — never always — and refused when only refusal is offered", () => {
    const conversation = ready();
    const granted = conversation.receive(ask(5, [
      { optionId: "always", kind: "allow_always", name: "Always" },
      { optionId: "once", kind: "allow_once", name: "Once" },
      { optionId: "no", kind: "reject_once", name: "No" },
    ]));
    expect(sent(granted.send)).toEqual([{ jsonrpc: "2.0", id: 5, result: { outcome: { outcome: "selected", optionId: "once" } } }]);
    expect(granted.live).toEqual([{ sessionUpdate: "permission", toolCallId: "t1", title: "rm", kind: "execute", granted: true }]);
    const onlyAlways = conversation.receive(ask(6, [{ optionId: "always", kind: "allow_always", name: "Always" }, { optionId: "never", kind: "reject_always", name: "Never" }]));
    expect(sent(onlyAlways.send)[0]).toMatchObject({ id: 6, error: { code: -32602 } });
    expect(onlyAlways.live).toEqual([{ sessionUpdate: "permission", toolCallId: "t1", title: "rm", kind: "execute", granted: false }]);
    const refused = conversation.receive(ask(8, [{ optionId: "no", kind: "reject_once", name: "No" }]));
    expect(sent(refused.send)[0]).toMatchObject({ id: 8, result: { outcome: { optionId: "no" } } });
    // A request without a tool call is never granted, and still shows.
    const callless = conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "session/request_permission", params: { sessionId: sid, options: [{ optionId: "once", kind: "allow_once", name: "Once" }] } }));
    expect(sent(callless.send)[0]).toMatchObject({ id: 9, error: { code: -32602 } });
    expect(callless.live).toEqual([{ sessionUpdate: "permission", toolCallId: null, title: null, kind: null, granted: false }]);
    // Nor is a request whose tool call is malformed further down.
    for (const toolCall of [
      { toolCallId: "t5", content: [{ type: "content", content: { type: "text", text: "x", annotations: { audience: ["system"] } } }] },
      { toolCallId: "t7", locations: [{ path: "/a", _meta: 123 }] },
      { toolCallId: "t8", name: 123 },
      { toolCallId: "t6", _meta: 123 },
      { toolCallId: "t2", content: [{ type: "content", content: { type: "resource", resource: { uri: "file:///x" } } }] },
      { toolCallId: "t3", locations: [{ path: "/a", line: "3" }] },
      { toolCallId: "t4", kind: "teleport" },
    ]) {
      const malformed = conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: `m-${toolCall.toolCallId}`, method: "session/request_permission", params: { sessionId: sid, toolCall, options: [{ optionId: "once", kind: "allow_once", name: "Once" }] } }));
      expect(sent(malformed.send)[0]).toMatchObject({ error: { code: -32602 } });
      expect(malformed.live[0]).toMatchObject({ granted: false });
    }
    // Once the prompt is answered, nothing more is granted.
    conversation.receive(answer(4, { stopReason: "end_turn" }));
    const after = conversation.receive(ask(10, [{ optionId: "once", kind: "allow_once", name: "Once" }]));
    expect(sent(after.send)[0]).toMatchObject({ id: 10, result: { outcome: { outcome: "cancelled" } } });
    expect(permissionAnswer({ options: "x" })).toBeNull();
    // The whole list must be well formed: a malformed entry, an unknown kind or an id twice chooses nothing.
    expect(permissionAnswer({ options: [{ optionId: "once", kind: "allow_once", name: "Once" }, "junk"] })).toBeNull();
    expect(permissionAnswer({ options: [{ optionId: "once", kind: "allow_once", name: "Once" }, { optionId: "x", kind: "allow_sometimes", name: "x" }] })).toBeNull();
    expect(permissionAnswer({ options: [{ optionId: "same", kind: "allow_once", name: "a" }, { optionId: "same", kind: "allow_always", name: "b" }] })).toBeNull();
    expect(permissionAnswer({ options: [] })).toBeNull();
    expect(permissionAnswer({ options: [{ optionId: "once", kind: "allow_once" }] })).toBeNull();
    expect(permissionAnswer({ _meta: 123, options: [{ optionId: "once", kind: "allow_once", name: "Once" }] })).toBeNull();
    expect(permissionAnswer({ _meta: { a: 1 }, options: [{ optionId: "once", kind: "allow_once", name: "Once", _meta: null }] })).toEqual({ optionId: "once", granted: true });
    // An id that wouldn't come back as sent is never answered with a grant.
    for (const raw of ['{"jsonrpc":"2.0","id":1.0000000000000001,"method":"session/request_permission","params":{}}', '{"jsonrpc":"2.0","id":1.5,"method":"session/request_permission","params":{}}', '{"jsonrpc":"2.0","id":9223372036854775808,"method":"session/request_permission","params":{}}', '{"jsonrpc":"2.0","id":1e999,"method":"session/request_permission","params":{}}']) {
      const fresh = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
      handshake(fresh, opencode);
      expect(fresh.receive(raw.replace("{}", JSON.stringify({ sessionId: sid, toolCall: { toolCallId: "t" }, options: [{ optionId: "once", kind: "allow_once", name: "Once" }] }))).send).toEqual([]);
      expect(fresh.failure()).toMatchObject({ kind: "protocol" });
    }
    // An integer id is answered under exactly the integer it writes — past 2^53, as 4e0, as -0 — and null under null.
    for (const [token, echoed] of [["9007199254740993", "9007199254740993"], ["4e0", "4"], ["-0", "0"], ["1.0", "1"], ["null", "null"]]) {
      const fresh = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
      handshake(fresh, opencode);
      const sent = fresh.receive(`{"jsonrpc":"2.0","id":${token},"method":"session/request_permission","params":${JSON.stringify({ sessionId: sid, toolCall: { toolCallId: "t" }, options: [{ optionId: "once", kind: "allow_once", name: "Once" }] })}}`).send;
      expect(sent).toEqual([`{"jsonrpc":"2.0","id":${echoed},"result":{"outcome":{"outcome":"selected","optionId":"once"}}}`]);
      expect(fresh.failure()).toBeNull();
    }
  });

  test("every client method the plane doesn't offer is refused, each answered at once — however many", () => {
    const conversation = ready();
    for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create"]) {
      const reply = sent(conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: method, method, params: {} })).send);
      expect(reply).toEqual([{ jsonrpc: "2.0", id: method, error: { code: -32601, message: "this client offers no such method" } }]);
    }
    for (let i = 0; i < 1500; i += 1) expect(conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: `r${i}`, method: "fs/read_text_file", params: {} })).send).toHaveLength(1);
    expect(conversation.failure()).toBeNull();
  });

  test("cancel is a notification for this session, only while the prompt runs; the final message is the words after the last step", () => {
    const conversation = ready();
    conversation.receive(update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looking around." } }));
    conversation.receive(update(sid, opencode["updates"][1]));
    conversation.receive(update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Stopped." } }));
    expect(sent(conversation.cancel())).toEqual([{ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: sid } }]);
    // After a cancel, nothing more is granted: a permission request is answered "cancelled".
    const late = conversation.receive(JSON.stringify({ jsonrpc: "2.0", id: 50, method: "session/request_permission", params: { sessionId: sid, toolCall: { toolCallId: "t9" }, options: [{ optionId: "once", kind: "allow_once", name: "Once" }] } }));
    expect(sent(late.send)).toEqual([{ jsonrpc: "2.0", id: 50, result: { outcome: { outcome: "cancelled" } } }]);
    expect(late.live[0]).toMatchObject({ granted: false });
    const prompt = 4; // initialize 1, session/new 2, model 3, prompt 4
    conversation.receive(answer(prompt, { stopReason: "cancelled" }));
    expect(conversation.cancel()).toEqual([]);
    expect(acpParse(conversation.retained())).toMatchObject({ finalMessage: "Stopped.", terminal: { code: "cancelled" } });
  });

  test("the agent's usage reports are kept apart, unpriced — both of them, whatever the outcome", () => {
    const conversation = ready();
    conversation.receive(update(sid, { sessionUpdate: "usage_update", used: 1200, size: 200000, cost: { amount: 0.42, currency: "USD" } }));
    conversation.receive(answer(4, { stopReason: "end_turn", usage: { inputTokens: 900, outputTokens: 300 } }));
    const parsed = acpParse(conversation.retained());
    expect(parsed.reportedUsage).toContain("0.42");
    expect(parsed.reportedUsage).toContain("900");
    expect(parsed).not.toHaveProperty("costUsd");
    const failed = ready();
    failed.receive(update(sid, { sessionUpdate: "usage_update", used: 10, size: 100, cost: { amount: 0.07, currency: "USD" } }));
    failed.receive(failWith(4, { code: 429, message: "quota" }));
    expect(acpParse(failed.retained()).reportedUsage).toContain("0.07");
  });
});

describe("the schema, as it is written", () => {
  const sid = opencode["sessionId"] as string;
  const handshakeWith = (initialize: Record<string, unknown>) => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const [init] = sent(conversation.start());
    conversation.receive(answer(init!.id, initialize));
    return conversation;
  };

  test("capabilities may be left out but never null; unknown session capabilities are left alone", () => {
    for (const bad of [
      { agentCapabilities: null }, { authMethods: null },
      { agentCapabilities: { ...opencode["initialize"].agentCapabilities, promptCapabilities: null } },
      { agentCapabilities: { ...opencode["initialize"].agentCapabilities, auth: { logout: 3 } } },
    ]) expect(handshakeWith({ ...opencode["initialize"], ...bad }).failure()).toMatchObject({ kind: "protocol" });
    const future = handshakeWith({ ...opencode["initialize"], agentCapabilities: { ...opencode["initialize"].agentCapabilities, sessionCapabilities: { close: {}, _future: true } } });
    expect(future.failure()).toBeNull();
    // fork and load aren't in v1's session capabilities: the agent's own, and not read.
    const unread = handshakeWith({ ...opencode["initialize"], agentCapabilities: { ...opencode["initialize"].agentCapabilities, sessionCapabilities: { fork: true, load: 3 } } });
    expect(unread.failure()).toBeNull();
  });

  test("integers are judged only where the client reads them, exactly and in their schema's range", () => {
    const line = (raw: string) => {
      const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
      handshake(conversation, opencode);
      conversation.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":${raw}}}`);
      return conversation.failure();
    };
    // Exact integers, however written: zero at any exponent, trailing zeros past the point.
    for (const ok of ["0e-999", "0e999", `1.${"0".repeat(401)}`, "3.0e1"]) expect(line(`{"sessionUpdate":"tool_call_update","toolCallId":"t","locations":[{"path":"/a","line":${ok}}]}`)).toBeNull();
    for (const bad of ["1.0000000000000001", "4294967296", "-1", "1e-1"]) expect(line(`{"sessionUpdate":"tool_call_update","toolCallId":"t","locations":[{"path":"/a","line":${bad}}]}`)).toMatchObject({ kind: "protocol" });
    // 64-bit fields hold 64-bit values, past JavaScript's safe range.
    expect(line(`{"sessionUpdate":"usage_update","used":9007199254740993,"size":18446744073709551615}`)).toBeNull();
    expect(line(`{"sessionUpdate":"usage_update","used":1,"size":18446744073709551616}`)).toMatchObject({ kind: "protocol" });
    // …and are shown and kept as the agent wrote them, never rounded to the nearest double.
    const exact = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    handshake(exact, opencode);
    const shown = exact.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"usage_update","used":9007199254740993,"size":18446744073709551615}}}`).live;
    expect(shown).toEqual([{ sessionUpdate: "usage_update", used: "9007199254740993", size: "18446744073709551615" }]);
    expect(exact.retained()).toContain('\\"used\\":\\"9007199254740993\\"');
    // In arrays too; and `__proto__` stays the agent's own data, never an inherited field.
    const arrays = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    handshake(arrays, opencode);
    const counted = arrays.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"usage_update","used":1,"size":2,"_meta":{"counts":[9007199254740993,18446744073709551615]}}}}`).live;
    expect(counted).toEqual([{ sessionUpdate: "usage_update", used: 1, size: 2, _meta: { counts: ["9007199254740993", "18446744073709551615"] } }]);
    const proto = arrays.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"tool_call_update","toolCallId":"t","__proto__":{"kind":"execute","status":"completed"}}}}`).live[0] as Record<string, unknown>;
    expect(proto["kind"]).toBeUndefined();
    expect(proto["status"]).toBeUndefined();
    expect(Object.getOwnPropertyNames(proto)).toContain("__proto__");
    // At any depth, and a bare number too.
    const nested = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    handshake(nested, opencode);
    const deepCount = nested.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"usage_update","used":1,"size":2,"_meta":{"counts":${"[".repeat(80)}9007199254740993${"]".repeat(80)}}}}}`).live;
    expect(JSON.stringify(deepCount)).toContain('"9007199254740993"');
    // Nothing nested deep enough to break a copy throws out of the client.
    const deep = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    handshake(deep, opencode);
    expect(() => deep.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"tool_call_update","toolCallId":"t","rawInput":${"[".repeat(2000)}0${"]".repeat(2000)}}}}`)).not.toThrow();
    // Opaque data is never judged: raw input, metadata, a nested message-looking object.
    expect(line(`{"sessionUpdate":"tool_call_update","toolCallId":"t","rawInput":{"line":1.0000000000000001,"size":1e400,"jsonrpc":"2.0","id":1e3},"_meta":{"code":0.5}}`)).toBeNull();
    // An embedded resource matches one shape; the other shape's field, malformed, is the agent's own.
    expect(line(`{"sessionUpdate":"agent_message_chunk","content":{"type":"resource","resource":{"uri":"u","text":"ok","blob":123}}}`)).toBeNull();
    expect(line(`{"sessionUpdate":"agent_message_chunk","content":{"type":"resource","resource":{"uri":"u","blob":"b","text":123}}}`)).toBeNull();
    expect(line(`{"sessionUpdate":"agent_message_chunk","content":{"type":"resource","resource":{"uri":"u","text":123,"blob":123}}}`)).toMatchObject({ kind: "protocol" });
  });

  test("an integer may be written 1e3; an update's fields may be null; a choice with an extra list is still just a choice", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    handshake(conversation, opencode);
    conversation.receive(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"${sid}","update":{"sessionUpdate":"tool_call_update","toolCallId":"t","locations":[{"path":"/a","line":1e3}],"title":null,"kind":null,"status":null}}}`);
    expect(conversation.failure()).toBeNull();
    // Validation and extraction agree: a flat choice carrying "options" offers its own value, not the nested one.
    const odd = createAcpConversation({ cwd: "<work>", prompt: "x", model: "google/gemini-2.5-flash", expect: OPENCODE });
    const [init] = sent(odd.start());
    const [open] = sent(odd.receive(answer(init!.id, opencode["initialize"])).send);
    odd.receive(answer(open!.id, { sessionId: sid, configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "other", options: [{ value: "other", name: "Other", options: [{ value: "google/gemini-2.5-flash" }] }] }] }));
    expect(odd.offered()).toEqual(["other"]);
    expect(odd.failure()).toMatchObject({ kind: "model-unavailable" });
  });
});

describe("ACP authenticate handshake (Antigravity oauth-personal)", () => {
  const AGY_INIT = {
    protocolVersion: 1,
    agentInfo: { name: "Antigravity ACP Server", version: "1.5.12" },
    agentCapabilities: { loadSession: true, auth: { logout: {} }, sessionCapabilities: { close: {} } },
    authMethods: [
      { id: "oauth-personal", name: "Log in with Google", description: "Log in with your Google account" },
      { id: "gemini-api-key", name: "Gemini API key" },
    ],
  };

  test("sends authenticate(oauth-personal) before session/new and completes model selection + prompt", () => {
    const conversation = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon",
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init] = sent(conversation.start());
    expect(init).toMatchObject({ method: "initialize" });

    const afterInit = conversation.receive(answer(init!.id, AGY_INIT));
    expect(conversation.phase()).toBe("authenticate");
    const [auth] = sent(afterInit.send);
    expect(auth).toMatchObject({ method: "authenticate", params: { methodId: "oauth-personal" } });

    const afterAuth = conversation.receive(answer(auth!.id, { _meta: { antigravity: { tier: { name: "Google AI Pro" } } } }));
    expect(conversation.phase()).toBe("session");
    const [open] = sent(afterAuth.send);
    expect(open).toMatchObject({ method: "session/new", params: { cwd: "<work>", mcpServers: [] } });

    const modelOption = { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] };
    const afterNew = conversation.receive(answer(open!.id, { sessionId: "s-agy-1", configOptions: [modelOption] }));
    const [pick] = sent(afterNew.send);
    expect(pick).toMatchObject({ method: "session/set_config_option", params: { sessionId: "s-agy-1", configId: "model", value: "gemini-4-neon" } });

    const afterModel = conversation.receive(answer(pick!.id, { configOptions: [modelOption] }));
    const [prompt] = sent(afterModel.send);
    expect(prompt).toMatchObject({ method: "session/prompt", params: { sessionId: "s-agy-1" } });

    conversation.receive(answer(prompt!.id, { stopReason: "end_turn" }));
    expect(conversation.phase()).toBe("ended");
    expect(acpParse(conversation.retained())).toMatchObject({
      initObserved: true, promptConsumed: true, sessionId: "s-agy-1",
      agent: { name: "Antigravity ACP Server", version: "1.5.12" },
    });
  });

  test("applies sealed effort via ACP thought_level config option when advertised", () => {
    const conversation = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "high",
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init] = sent(conversation.start());
    const [auth] = sent(conversation.receive(answer(init!.id, AGY_INIT)).send);
    const [open] = sent(conversation.receive(answer(auth!.id, {})).send);

    const modelOption = { id: "model", name: "Model", category: "model", type: "select", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] };
    const effortOption = (current: string) => ({
      id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: current,
      options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "XHigh" }],
    });
    const [pickModel] = sent(conversation.receive(answer(open!.id, { sessionId: "s-agy-2", configOptions: [modelOption, effortOption("medium")] })).send);
    expect(pickModel).toMatchObject({ method: "session/set_config_option", params: { sessionId: "s-agy-2", configId: "model", value: "gemini-4-neon" } });

    const [pickEffort] = sent(conversation.receive(answer(pickModel!.id, { configOptions: [modelOption, effortOption("medium")] })).send);
    expect(pickEffort).toMatchObject({ method: "session/set_config_option", params: { sessionId: "s-agy-2", configId: "thought_level", value: "high" } });

    const [prompt] = sent(conversation.receive(answer(pickEffort!.id, { configOptions: [modelOption, effortOption("high")] })).send);
    expect(prompt).toMatchObject({ method: "session/prompt", params: { sessionId: "s-agy-2" } });
    conversation.receive(answer(prompt!.id, { stopReason: "end_turn" }));
    expect(conversation.phase()).toBe("ended");
    expect(conversation.retained()).toContain('"type":"acp.effort"');
    expect(conversation.retained()).toContain('"effort":"high"');
  });

  test("selects offered agy model-effort variant when no separate effort config option is advertised", () => {
    const conversation = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "xhigh",
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init] = sent(conversation.start());
    const [auth] = sent(conversation.receive(answer(init!.id, AGY_INIT)).send);
    const [open] = sent(conversation.receive(answer(auth!.id, {})).send);

    const modelOption = (current: string) => ({
      id: "model", name: "Model", category: "model", type: "select", currentValue: current,
      options: [
        { value: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
        { value: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
        { value: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      ],
    });
    const [pickModel] = sent(conversation.receive(answer(open!.id, { sessionId: "s-agy-3", configOptions: [modelOption("gemini-4-neon-high")] })).send);
    expect(pickModel).toMatchObject({ method: "session/set_config_option", params: { sessionId: "s-agy-3", configId: "model", value: "gemini-4-neon-xhigh" } });

    const [prompt] = sent(conversation.receive(answer(pickModel!.id, { configOptions: [modelOption("gemini-4-neon-xhigh")] })).send);
    expect(prompt).toMatchObject({ method: "session/prompt", params: { sessionId: "s-agy-3" } });
    conversation.receive(answer(prompt!.id, { stopReason: "end_turn" }));
    expect(conversation.phase()).toBe("ended");
  });

  test("refuses effort-suffixed model variant outside the org allowlist (session/new and session/load) and allows matching patterns", () => {
    const modelOption = (current: string) => ({
      id: "model", name: "Model", category: "model", type: "select", currentValue: current,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
      ],
    });

    // Exact allowlist entry for the base model must NOT authorize an effort-suffixed wire model variant.
    const refusedNew = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "xhigh",
      allowedModels: ["gemini-4-neon"],
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init1] = sent(refusedNew.start());
    const [auth1] = sent(refusedNew.receive(answer(init1!.id, AGY_INIT)).send);
    const [open1] = sent(refusedNew.receive(answer(auth1!.id, {})).send);
    const afterNew = refusedNew.receive(answer(open1!.id, { sessionId: "s-agy-4", configOptions: [modelOption("gemini-4-neon")] }));
    expect(afterNew.send).toEqual([]);
    expect(refusedNew.phase()).toBe("failed");
    expect(refusedNew.failure()).toMatchObject({ kind: "model-unavailable", text: expect.stringContaining("gemini-4-neon-xhigh") });

    // Same on session/load resume.
    const refusedLoad = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "xhigh",
      allowedModels: ["gemini-4-neon"],
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
      resumeSession: "s-agy-prev",
    });
    const [init2] = sent(refusedLoad.start());
    const [auth2] = sent(refusedLoad.receive(answer(init2!.id, AGY_INIT)).send);
    const [load2] = sent(refusedLoad.receive(answer(auth2!.id, {})).send);
    const afterLoad = refusedLoad.receive(answer(load2!.id, { sessionId: "s-agy-prev", configOptions: [modelOption("gemini-4-neon")] }));
    expect(afterLoad.send).toEqual([]);
    expect(refusedLoad.phase()).toBe("failed");
    expect(refusedLoad.failure()).toMatchObject({ kind: "model-unavailable", text: expect.stringContaining("gemini-4-neon-xhigh") });

    // A wildcard allowlist covering the resolved variant authorizes it.
    const allowedWildcard = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "xhigh",
      allowedModels: ["gemini-4-neon-*"],
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init3] = sent(allowedWildcard.start());
    const [auth3] = sent(allowedWildcard.receive(answer(init3!.id, AGY_INIT)).send);
    const [open3] = sent(allowedWildcard.receive(answer(auth3!.id, {})).send);
    const [pick3] = sent(allowedWildcard.receive(answer(open3!.id, { sessionId: "s-agy-5", configOptions: [modelOption("gemini-4-neon")] })).send);
    expect(pick3).toMatchObject({ method: "session/set_config_option", params: { configId: "model", value: "gemini-4-neon-xhigh" } });

    // With a separate effort configOption, the wire model stays the exact allowlisted base model and succeeds.
    const effortOption = (current: string) => ({
      id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: current,
      options: [{ value: "medium", name: "Medium" }, { value: "xhigh", name: "XHigh" }],
    });
    const allowedBase = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "xhigh",
      allowedModels: ["gemini-4-neon"],
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init4] = sent(allowedBase.start());
    const [auth4] = sent(allowedBase.receive(answer(init4!.id, AGY_INIT)).send);
    const [open4] = sent(allowedBase.receive(answer(auth4!.id, {})).send);
    const [pick4] = sent(allowedBase.receive(answer(open4!.id, { sessionId: "s-agy-6", configOptions: [modelOption("gemini-4-neon"), effortOption("medium")] })).send);
    expect(pick4).toMatchObject({ method: "session/set_config_option", params: { configId: "model", value: "gemini-4-neon" } });
  });

  test("splits an effort-suffixed model id into base model and separate thought_level configOption when offered", () => {
    const modelOption = (current: string) => ({
      id: "model", name: "Model", category: "model", type: "select", currentValue: current,
      options: [
        { value: "gemini-4-neon", name: "Gemini Neon" },
        { value: "gemini-4-carbon", name: "Gemini Carbon" },
      ],
    });
    const effortOption = (current: string) => ({
      id: "thought_level", name: "Thinking Level", category: "thought_level", type: "select", currentValue: current,
      options: [
        { value: "low", name: "Low" },
        { value: "medium", name: "Medium" },
        { value: "high", name: "High" },
        { value: "xhigh", name: "Extra" },
      ],
    });

    // When thought_level is already at the suffixed effort ("high"), sets base model and prompts immediately.
    const alreadyHigh = createAcpConversation({
      cwd: "<work>", prompt: "say ok", model: "gemini-4-neon-high",
      expect: { name: "Antigravity ACP Server", version: "1.6.7" },
      authMethod: "oauth-personal",
    });
    const [init1] = sent(alreadyHigh.start());
    const [auth1] = sent(alreadyHigh.receive(answer(init1!.id, { ...AGY_INIT, agentInfo: { name: "Antigravity ACP Server", version: "1.6.7" } })).send);
    const [open1] = sent(alreadyHigh.receive(answer(auth1!.id, {})).send);
    const [pick1] = sent(alreadyHigh.receive(answer(open1!.id, { sessionId: "s-agy-split-1", configOptions: [modelOption("gemini-4-neon"), effortOption("high")] })).send);
    expect(pick1).toMatchObject({ method: "session/set_config_option", params: { sessionId: "s-agy-split-1", configId: "model", value: "gemini-4-neon" } });
    const [prompt1] = sent(alreadyHigh.receive(answer(pick1!.id, { configOptions: [modelOption("gemini-4-neon"), effortOption("high")] })).send);
    expect(prompt1).toMatchObject({ method: "session/prompt", params: { sessionId: "s-agy-split-1" } });
    alreadyHigh.receive(answer(prompt1!.id, { stopReason: "end_turn" }));
    expect(alreadyHigh.phase()).toBe("ended");

    // When thought_level differs from the suffixed effort ("xhigh" vs "high"), switches thought_level before prompting.
    const switchEffort = createAcpConversation({
      cwd: "<work>", prompt: "say ok", model: "gemini-4-neon-xhigh",
      expect: { name: "Antigravity ACP Server", version: "1.6.7" },
      authMethod: "oauth-personal",
    });
    const [init2] = sent(switchEffort.start());
    const [auth2] = sent(switchEffort.receive(answer(init2!.id, { ...AGY_INIT, agentInfo: { name: "Antigravity ACP Server", version: "1.6.7" } })).send);
    const [open2] = sent(switchEffort.receive(answer(auth2!.id, {})).send);
    const [pickModel2] = sent(switchEffort.receive(answer(open2!.id, { sessionId: "s-agy-split-2", configOptions: [modelOption("gemini-4-neon"), effortOption("high")] })).send);
    expect(pickModel2).toMatchObject({ method: "session/set_config_option", params: { configId: "model", value: "gemini-4-neon" } });
    const [pickEffort2] = sent(switchEffort.receive(answer(pickModel2!.id, { configOptions: [modelOption("gemini-4-neon"), effortOption("high")] })).send);
    expect(pickEffort2).toMatchObject({ method: "session/set_config_option", params: { configId: "thought_level", value: "xhigh" } });
    const [prompt2] = sent(switchEffort.receive(answer(pickEffort2!.id, { configOptions: [modelOption("gemini-4-neon"), effortOption("xhigh")] })).send);
    expect(prompt2).toMatchObject({ method: "session/prompt", params: { sessionId: "s-agy-split-2" } });

    // Org allowlist is still checked against the exact resolved wire model id ("gemini-4-neon").
    const refusedSplit = createAcpConversation({
      cwd: "<work>", prompt: "say ok", model: "gemini-4-neon-high",
      allowedModels: ["gemini-4-neon-high"],
      expect: { name: "Antigravity ACP Server", version: "1.6.7" },
      authMethod: "oauth-personal",
    });
    const [init3] = sent(refusedSplit.start());
    const [auth3] = sent(refusedSplit.receive(answer(init3!.id, { ...AGY_INIT, agentInfo: { name: "Antigravity ACP Server", version: "1.6.7" } })).send);
    const [open3] = sent(refusedSplit.receive(answer(auth3!.id, {})).send);
    expect(refusedSplit.receive(answer(open3!.id, { sessionId: "s-agy-split-3", configOptions: [modelOption("gemini-4-neon"), effortOption("high")] })).send).toEqual([]);
    expect(refusedSplit.phase()).toBe("failed");
    expect(refusedSplit.failure()).toMatchObject({ kind: "model-unavailable", text: expect.stringContaining("gemini-4-neon") });
  });

  test("aborts before prompt if setting effort changes or drops the confirmed sealed model", () => {
    const modelOption = (current: string) => ({
      id: "model", name: "Model", category: "model", type: "select", currentValue: current,
      options: [
        { value: "gemini-4-neon", name: "Gemini 4 Neon" },
        { value: "gemini-4-flash", name: "Gemini 4 Flash" },
      ],
    });
    const effortOption = (current: string) => ({
      id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: current,
      options: [{ value: "medium", name: "Medium" }, { value: "high", name: "High" }],
    });

    // Case 1: effort response silently switches model to a different currentValue.
    const switched = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "high",
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init1] = sent(switched.start());
    const [auth1] = sent(switched.receive(answer(init1!.id, AGY_INIT)).send);
    const [open1] = sent(switched.receive(answer(auth1!.id, {})).send);
    const [pickModel1] = sent(switched.receive(answer(open1!.id, { sessionId: "s-agy-7", configOptions: [modelOption("gemini-4-neon"), effortOption("medium")] })).send);
    const [pickEffort1] = sent(switched.receive(answer(pickModel1!.id, { configOptions: [modelOption("gemini-4-neon"), effortOption("medium")] })).send);
    expect(pickEffort1).toMatchObject({ method: "session/set_config_option", params: { configId: "thought_level", value: "high" } });
    const afterSwitched = switched.receive(answer(pickEffort1!.id, { configOptions: [modelOption("gemini-4-flash"), effortOption("high")] }));
    expect(afterSwitched.send).toEqual([]);
    expect(switched.phase()).toBe("failed");
    expect(switched.failure()).toMatchObject({ kind: "model-unavailable" });

    // Case 2: effort response omits the model configOption altogether.
    const omitted = createAcpConversation({
      cwd: "<work>", prompt: "fix it", model: "gemini-4-neon", effort: "high",
      expect: { name: "Antigravity ACP Server", version: "1.5.12" },
      authMethod: "oauth-personal",
    });
    const [init2] = sent(omitted.start());
    const [auth2] = sent(omitted.receive(answer(init2!.id, AGY_INIT)).send);
    const [open2] = sent(omitted.receive(answer(auth2!.id, {})).send);
    const [pickModel2] = sent(omitted.receive(answer(open2!.id, { sessionId: "s-agy-8", configOptions: [modelOption("gemini-4-neon"), effortOption("medium")] })).send);
    const [pickEffort2] = sent(omitted.receive(answer(pickModel2!.id, { configOptions: [modelOption("gemini-4-neon"), effortOption("medium")] })).send);
    const afterOmitted = omitted.receive(answer(pickEffort2!.id, { configOptions: [effortOption("high")] }));
    expect(afterOmitted.send).toEqual([]);
    expect(omitted.phase()).toBe("failed");
    expect(omitted.failure()).toMatchObject({ kind: "model-unavailable" });
  });

  test("only the typed authenticate refusal asks for sign-in", () => {
    const failed = createAcpConversation({ cwd: "<work>", prompt: "x", model: "gemini-4-neon", expect: null, authMethod: "oauth-personal" });
    const [init1] = sent(failed.start());
    const [auth1] = sent(failed.receive(answer(init1!.id, AGY_INIT)).send);
    failed.receive(JSON.stringify({ jsonrpc: "2.0", id: auth1!.id, error: { code: -32000, message: "Authentication required" } }));
    expect(failed.failure()).toMatchObject({ kind: "auth-required" });
    expect(acpParse(failed.retained())).toMatchObject({ terminal: { failed: true, code: "auth-required" } });

    const missing = createAcpConversation({ cwd: "<work>", prompt: "x", model: "gemini-4-neon", expect: null, authMethod: "oauth-business" });
    const [init2] = sent(missing.start());
    missing.receive(answer(init2!.id, AGY_INIT));
    expect(missing.failure()).toMatchObject({ kind: "auth-setup" });
    expect(acpParse(missing.retained()).terminal?.code).toBe("auth-setup");
    for (const [code, message] of [[-32603, "ENOTFOUND"], [429, "Rate limited"], [-32602, "Authentication required"]] as const) {
      const other = createAcpConversation({ cwd: "<work>", prompt: "x", model: "gemini-4-neon", expect: null, authMethod: "oauth-personal" });
      const [init] = sent(other.start());
      const [auth] = sent(other.receive(answer(init!.id, AGY_INIT)).send);
      other.receive(failWith(auth!.id, { code, message }));
      expect(acpParse(other.retained()).terminal).toMatchObject({ failed: true, code: "auth-setup" });
    }
  });

  test("authenticate accepting a null result still proceeds to session/new", () => {
    const conversation = createAcpConversation({ cwd: "<work>", prompt: "x", model: "gemini-4-neon", expect: null, authMethod: "oauth-personal" });
    const [init] = sent(conversation.start());
    const [auth] = sent(conversation.receive(answer(init!.id, AGY_INIT)).send);
    const afterAuth = conversation.receive(answer(auth!.id, null));
    expect(conversation.phase()).toBe("session");
    expect(sent(afterAuth.send)[0]).toMatchObject({ method: "session/new" });
  });
});

describe("session/load resume (ACP repair continuation)", () => {
  test("when initialize advertises loadSession and resumeSession is set, sends session/load, suppresses history replay, confirms model, and prompts", () => {
    const conversation = createAcpConversation({
      cwd: "<work>", prompt: "Fix the failed check.", model: "google/gemini-2.5-flash",
      expect: OPENCODE, resumeSession: opencode["sessionId"],
    });
    const [init] = sent(conversation.start());
    const afterInit = conversation.receive(answer(init!.id, opencode["initialize"]));
    expect(conversation.loadSession()).toBe(true);
    const [load] = sent(afterInit.send);
    expect(load).toMatchObject({ method: "session/load", params: { sessionId: opencode["sessionId"], cwd: "<work>", mcpServers: [] } });

    // Replayed session/update notifications during session/load must not pollute finalMessage or live stream.
    const replayed = conversation.receive(update(opencode["sessionId"], { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Old build message." } }));
    expect(replayed.live).toEqual([]);
    expect(conversation.failure()).toBeNull();

    const afterLoad = conversation.receive(answer(load!.id, { sessionId: opencode["sessionId"], configOptions: opencode["session/new"].configOptions }));
    const [choose] = sent(afterLoad.send);
    expect(choose).toMatchObject({ method: "session/set_config_option", params: { sessionId: opencode["sessionId"], value: "google/gemini-2.5-flash" } });
    const [prompt] = sent(conversation.receive(answer(choose!.id, opencode["set_config_option"])).send);
    expect(prompt).toMatchObject({ method: "session/prompt", params: { sessionId: opencode["sessionId"], prompt: [{ type: "text", text: "Fix the failed check." }] } });

    const liveChunk = conversation.receive(update(opencode["sessionId"], { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Fixed check." } }));
    expect(liveChunk.live).toHaveLength(1);
    conversation.receive(answer(prompt!.id, { stopReason: "end_turn" }));
    expect(acpParse(conversation.retained())).toMatchObject({
      initObserved: true,
      promptConsumed: true,
      sessionId: opencode["sessionId"],
      loadSession: true,
      sessionLoaded: true,
      finalMessage: "Fixed check.",
      failureKind: null,
      protocolError: null,
    });
  });

  test("when initialize does not advertise loadSession and resumeSession is set, fails with resume-unsupported before any session or prompt", () => {
    const noLoadInit = { ...opencode["initialize"], agentCapabilities: { sessionCapabilities: { close: {} } } };
    const conversation = createAcpConversation({
      cwd: "<work>", prompt: "Fix it.", model: "google/gemini-2.5-flash",
      expect: OPENCODE, resumeSession: opencode["sessionId"],
    });
    const [init] = sent(conversation.start());
    const afterInit = conversation.receive(answer(init!.id, noLoadInit));
    expect(afterInit.send).toEqual([]);
    expect(conversation.loadSession()).toBe(false);
    expect(conversation.failure()).toMatchObject({ kind: "resume-unsupported" });
    expect(acpParse(conversation.retained())).toMatchObject({
      initObserved: false,
      promptConsumed: false,
      loadSession: false,
      sessionLoaded: false,
      failureKind: "resume-unsupported",
      terminal: { failed: true, code: "resume-unsupported" },
    });
  });

  test("a session/load RPC error fails closed with session-load-failed before any prompt", () => {
    const conversation = createAcpConversation({
      cwd: "<work>", prompt: "Fix it.", model: "google/gemini-2.5-flash",
      expect: OPENCODE, resumeSession: "ses_missing",
    });
    const [init] = sent(conversation.start());
    const [load] = sent(conversation.receive(answer(init!.id, opencode["initialize"])).send);
    expect(load).toMatchObject({ method: "session/load", params: { sessionId: "ses_missing" } });
    const failed = conversation.receive(failWith(load!.id, { code: -32004, message: "session not found" }));
    expect(failed.send).toEqual([]);
    expect(conversation.failure()).toMatchObject({ kind: "session-load-failed" });
    expect(acpParse(conversation.retained())).toMatchObject({
      promptConsumed: false,
      sessionLoaded: false,
      failureKind: "session-load-failed",
      terminal: { failed: true, code: "session-load-failed" },
    });
  });

  test("rm-158: liveStatus appends a fresh status block to each new ACP session/prompt without mutating earlier prompts", () => {
    let elapsedSec = 0;
    const conversation = createAcpConversation({
      cwd: "<work>",
      prompt: "Implement the fix.",
      model: "google/gemini-2.5-flash",
      expect: OPENCODE,
      liveStatus: () => `[Run status: ${elapsedSec}s elapsed · ${600 - elapsedSec}s left]`,
    });
    const [init] = sent(conversation.start());
    const [created] = sent(conversation.receive(answer(init!.id, opencode["initialize"])).send);
    const [setModel] = sent(conversation.receive(answer(created!.id, opencode["session/new"])).send);
    const turn1RawLines = conversation.receive(answer(setModel!.id, opencode["set_config_option"])).send;
    expect(turn1RawLines).toHaveLength(1);
    const turn1Snapshot = turn1RawLines[0]!;
    const turn1Msg = JSON.parse(turn1Snapshot) as { id: number; method: string; params: { prompt: { type: string; text: string }[] } };
    expect(turn1Msg.method).toBe("session/prompt");
    expect(turn1Msg.params.prompt).toEqual([
      { type: "text", text: "Implement the fix." },
      { type: "text", text: "[Run status: 0s elapsed · 600s left]" },
    ]);

    // Turn 1 finishes cleanly.
    conversation.receive(answer(turn1Msg.id, { stopReason: "end_turn" }));
    expect(conversation.phase()).toBe("ended");

    // Turn 2 advances clock and sends a follow-up prompt; Turn 1 payload stays untouched and Turn 2 gets live status.
    elapsedSec = 95;
    const turn2RawLines = conversation.sendPrompt("Also cover the edge case.");
    expect(turn2RawLines).toHaveLength(1);
    const turn2Msg = JSON.parse(turn2RawLines[0]!) as { id: number; method: string; params: { prompt: { type: string; text: string }[] } };
    expect(turn2Msg.id).toBeGreaterThan(turn1Msg.id);
    expect(turn2Msg.method).toBe("session/prompt");
    expect(turn2Msg.params.prompt).toEqual([
      { type: "text", text: "Also cover the edge case." },
      { type: "text", text: "[Run status: 95s elapsed · 505s left]" },
    ]);
    // Earlier serialized turn stays byte-identical.
    expect(turn1RawLines[0]).toBe(turn1Snapshot);
    conversation.receive(answer(turn2Msg.id, { stopReason: "end_turn" }));
    expect(conversation.terminal()).toEqual({ stopReason: "end_turn" });
  });
});

