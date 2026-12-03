/**
 * Tests for:
 *  1. Pi coding agent RPC/JSONL driver (`src/pi-rpc.ts`)
 *  2. Pi provider wiring in Direct Chat (`providers.ts`, `direct-host.ts`), agent detection (`agent-detect.ts`), and handoffs (`agent-handoff.ts`)
 *  3. Mid-turn in-chat harness switching (`Claude -> Codex`, `Claude -> Pi`), queued follow-ups, HTTP API, and WebUI rendering
 */
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { appendFileSync, chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { fakePid } from "../test/fake-pid.js";
import { agentSetupOf, detectAgents } from "./agent-detect.js";
import { executeTaskHandoff, previewTaskHandoff } from "./agent-handoff.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./agent-thread/_test-kit.js";
import {
  DIRECT_CHAT_PROVIDERS,
  DirectChatHost,
  buildProviderCommand,
  buildSanitizedChildEnv,
  defaultModelForProvider,
  directChatPostureOf,
  isDirectChatProvider,
  parseDirectChatLine,
} from "./agent-thread/direct-host.js";
import { PI_CHAT_ISOLATION_ARGV, listDirectChatSubscriptionModels, readPiConfiguredModels } from "./agent-thread/providers.js";
import { declareNewInstallSolo } from "./install-mode.js";
import {
  MAX_PI_RPC_COMMAND_BYTES,
  buildPiChildEnv,
  buildPiRpcArgs,
  createPiRpcClient,
  formatPiRpcCommand,
  parsePiJsonlLine,
  type PiRpcEvent,
} from "./pi-rpc.js";
import { addApprover } from "./scope.js";
import { createDecisionServer } from "./serve.js";
import { openStore } from "./store.js";

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 424242;
  readonly killedSignals: Array<NodeJS.Signals | number | undefined> = [];
  private ended = false;

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killedSignals.push(signal);
    if (!this.ended) {
      this.ended = true;
      queueMicrotask(() => {
        this.stdout.end();
        this.stderr.end();
        this.emit("exit", 0, typeof signal === "string" ? signal : null);
        this.emit("close", 0, typeof signal === "string" ? signal : null);
      });
    }
    return true;
  }
}

function sendHttp(
  port: number,
  path: string,
  method: "GET" | "POST",
  opts: { cookie?: string; form?: URLSearchParams } = {},
): Promise<{ status: number; body: string; headers: IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const payload = opts.form ? opts.form.toString() : undefined;
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          host: `127.0.0.1:${port}`,
          connection: "close",
          ...(opts.cookie ? { cookie: opts.cookie, origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" } : {}),
          ...(payload !== undefined
            ? {
                "content-type": "application/x-www-form-urlencoded",
                "content-length": String(Buffer.byteLength(payload)),
              }
            : {}),
        },
      },
      res => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { body += chunk; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

describe("Pi RPC framing, JSONL parsing, secret scrubbing, and live client", () => {
  test("frames RPC args and stdin JSONL commands (prompt, steer, follow_up, abort, get_state) with size limits", () => {
    expect(buildPiRpcArgs({ noSession: true, modelId: "anthropic/claude-sonnet-4", thinking: "high" })).toEqual([
      "--mode", "rpc", "--no-session", "--model", "anthropic/claude-sonnet-4", "--thinking", "high",
    ]);
    expect(buildPiRpcArgs({ sessionId: "pi-sess-7", modelId: "default" })).toEqual([
      "--mode", "rpc", "--session", "pi-sess-7",
    ]);

    expect(JSON.parse(formatPiRpcCommand({ id: "c1", type: "prompt", message: "Inspect src/pi-rpc.ts" }))).toEqual({
      id: "c1", type: "prompt", message: "Inspect src/pi-rpc.ts",
    });
    expect(JSON.parse(formatPiRpcCommand({ id: "c2", type: "steer", message: "Focus on tests first" }))).toEqual({
      id: "c2", type: "steer", message: "Focus on tests first",
    });
    expect(JSON.parse(formatPiRpcCommand({ id: "c3", type: "follow_up", message: "Now run typecheck" }))).toEqual({
      id: "c3", type: "follow_up", message: "Now run typecheck",
    });
    expect(JSON.parse(formatPiRpcCommand({ id: "c4", type: "abort" }))).toEqual({ id: "c4", type: "abort" });
    expect(JSON.parse(formatPiRpcCommand({ id: "c5", type: "get_state" }))).toEqual({ id: "c5", type: "get_state" });
    expect(() => formatPiRpcCommand({ id: "big", type: "prompt", message: "x".repeat(MAX_PI_RPC_COMMAND_BYTES + 16) })).toThrow(/frame limit/i);
  });

  test("parses Pi JSONL streaming events and scrubs secrets from text, tool output, and errors", () => {
    expect(parsePiJsonlLine(JSON.stringify({ type: "session", id: "sess-pi-42" }))).toEqual([
      { kind: "session", sessionId: "sess-pi-42" },
    ]);

    const secret = "sk-ant-api03-SECRETTOKEN1234567890abcdef";
    const textEvents = parsePiJsonlLine(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", delta: `Hello\nANTHROPIC_API_KEY=${secret}\nWorld` },
    }));
    expect(textEvents).toHaveLength(1);
    expect(textEvents[0]?.kind).toBe("text_delta");
    if (textEvents[0]?.kind === "text_delta") {
      expect(textEvents[0].delta).toContain("Hello");
      expect(textEvents[0].delta).toContain("World");
      expect(textEvents[0].delta).not.toContain(secret);
    }

    expect(parsePiJsonlLine(JSON.stringify({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", delta: "Checking edge cases" },
    }))).toEqual([{ kind: "thinking_delta", delta: "Checking edge cases" }]);

    const startEv = parsePiJsonlLine(JSON.stringify({
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      args: { command: "npm test" },
    }));
    expect(startEv).toEqual([{
      kind: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "bash",
      detail: "npm test",
      args: { command: "npm test" },
    }]);

    const updateEv = parsePiJsonlLine(JSON.stringify({
      type: "tool_execution_update",
      toolCallId: "tc-1",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: `GH_TOKEN=ghp_1234567890abcdefghijklmnop1234567890` }] },
    }));
    expect(updateEv[0]?.kind).toBe("tool_execution_update");
    if (updateEv[0]?.kind === "tool_execution_update") {
      expect(updateEv[0].partialResult).not.toContain("ghp_1234567890");
    }

    expect(parsePiJsonlLine(JSON.stringify({
      type: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
      result: { content: [{ type: "text", text: "12 passed" }] },
    }))).toEqual([{
      kind: "tool_execution_end",
      toolCallId: "tc-1",
      toolName: "bash",
      isError: false,
      result: "12 passed",
    }]);

    const agentEnd = parsePiJsonlLine(JSON.stringify({
      type: "agent_end",
      messages: [
        { role: "assistant", usage: { input: 1200, output: 350, cacheRead: 400, cacheWrite: 50, cost: { total: 0.042 } } },
      ],
    }));
    expect(agentEnd).toEqual([{
      kind: "agent_end",
      usage: { inputTokens: 1200, outputTokens: 350, cacheReadTokens: 400, cacheCreationTokens: 50, thinkingTokens: 0, contextTokens: 1650, costUsd: 0.042 },
    }]);

    const errEv = parsePiJsonlLine(JSON.stringify({ type: "error", message: `Failed with token=${secret}` }));
    expect(errEv[0]?.kind).toBe("error");
    if (errEv[0]?.kind === "error") expect(errEv[0].message).not.toContain(secret);
  });

  test("PiRpcClient streams RPC commands over stdin, resolves responses, scrubs split-delta secrets, and sanitizes child env", async () => {
    const fakeChild = new FakeChildProcess();
    let capturedArgs: string[] = [];
    let capturedEnv: NodeJS.ProcessEnv = {};
    const receivedFrames: Array<Record<string, unknown>> = [];
    fakeChild.stdin.setEncoding("utf8");
    fakeChild.stdin.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) {
        if (line.trim() === "") continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        receivedFrames.push(parsed);
        const id = String(parsed["id"] ?? "");
        const type = String(parsed["type"] ?? "");
        if (type === "get_state") {
          fakeChild.stdout.write(`${JSON.stringify({ type: "response", id, command: "get_state", success: true, data: { sessionId: "pi-rpc-sess-1", isStreaming: false } })}\n`);
        } else {
          fakeChild.stdout.write(`${JSON.stringify({ type: "response", id, command: type, success: true, data: {} })}\n`);
        }
      }
    });

    const client = createPiRpcClient({
      cwd: tmpdir(),
      binary: "/fake/pi",
      modelId: "openai/gpt-5",
      thinking: "high",
      noSession: true,
      env: { PATH: "/usr/bin", HOME: "/home/someone", PI_CODING_AGENT_DIR: "/home/someone/.pi/agent", GH_TOKEN: "ghp_secret", ANTHROPIC_API_KEY: "sk-ant-drop" },
      homeDir: "/home/someone",
      spawnFn: (_bin, args, opts) => {
        capturedArgs = [...args];
        capturedEnv = opts.env ?? {};
        return fakeChild as unknown as ChildProcess;
      },
    });

    const events: PiRpcEvent[] = [];
    client.onEvent(ev => events.push(ev));

    const state = await client.getState();
    expect(state).toMatchObject({ sessionId: "pi-rpc-sess-1", isStreaming: false });
    expect(capturedArgs).toEqual(["--mode", "rpc", "--no-session", "--model", "openai/gpt-5", "--thinking", "high"]);
    expect(capturedEnv["PI_CODING_AGENT_DIR"]).toBe("/home/someone/.pi/agent");
    expect(capturedEnv["GH_TOKEN"]).toBeUndefined();
    expect(capturedEnv["ANTHROPIC_API_KEY"]).toBeUndefined();

    await client.prompt("Hello Pi");
    await client.steer("Check types");
    await client.followUp("Run tests");
    await client.abort();
    expect(receivedFrames.map(f => f["type"])).toEqual(["get_state", "prompt", "steer", "follow_up", "abort"]);

    // Secret split across two text_delta chunks must be redacted by rolling line check.
    const ended = new Promise<void>(resolve => { client.onEvent(ev => { if (ev.kind === "agent_end") resolve(); }); });
    fakeChild.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "ANTHROPIC_API_KEY=" } })}\n`);
    fakeChild.stdout.write(`${JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "sk-ant-api03-splitsecretvalue1234567890" } })}\n`);
    fakeChild.stdout.write(`${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
    await ended;

    const combinedText = events.filter(e => e.kind === "text_delta").map(e => e.delta).join("");
    expect(combinedText).not.toContain("sk-ant-api03-splitsecret");
    expect(events.some(e => e.kind === "agent_end")).toBe(true);

    await client.close();
    expect(fakeChild.killedSignals).toContain("SIGTERM");

    const childEnv = buildPiChildEnv({ PATH: "/usr/bin", HOME: "/h", PI_CODING_AGENT_DIR: "/h/.pi/agent", AWS_SECRET_ACCESS_KEY: "drop" }, "/h");
    expect(childEnv["PI_CODING_AGENT_DIR"]).toBe("/h/.pi/agent");
    expect(childEnv["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
  });
});

describe("Pi Direct Chat provider, catalog, agent detection, and task handoff", () => {
  const dirs: string[] = [];
  const tempDir = (p = "pi-test-") => mkTempDir(dirs, p);
  afterEach(() => cleanTempDirs(dirs));

  test("wires pi into DirectChatProvider, buildProviderCommand, parseDirectChatLine, sanitized env, and catalog", () => {
    expect(DIRECT_CHAT_PROVIDERS).toEqual(["claude", "codex", "gemini", "pi"]);
    // OpenRouter chats too, but needs a stored key and catalogue first, so it isn't one of the native four.
    expect(isDirectChatProvider("openrouter")).toBe(true);
    expect(isDirectChatProvider("pi")).toBe(true);
    expect(defaultModelForProvider("pi")).toBe("default");
    expect(directChatPostureOf("pi")).toMatchObject({ summary: "Runs commands without asking", sandboxed: true });

    expect(buildProviderCommand({ provider: "pi", modelId: "default", effort: "high", prompt: "Fix bug", sessionId: null })).toEqual([
      "--mode", "json", ...PI_CHAT_ISOLATION_ARGV, "-p", "Fix bug", "--thinking", "high",
    ]);
    expect(buildProviderCommand({ provider: "pi", modelId: "anthropic/claude-sonnet-4", effort: "xhigh", prompt: "Continue", sessionId: "pi-s1" })).toEqual([
      "--mode", "json", ...PI_CHAT_ISOLATION_ARGV, "-p", "Continue", "--model", "anthropic/claude-sonnet-4", "--thinking", "xhigh", "--session", "pi-s1",
    ]);

    const env = buildSanitizedChildEnv("pi", { PATH: "/usr/bin", HOME: "/h", PI_CODING_AGENT_DIR: "/h/.pi-custom", CLAUDE_CONFIG_DIR: "/h/.claude", GH_TOKEN: "ghp_drop" }, "/h");
    expect(env["PI_CODING_AGENT_DIR"]).toBe("/h/.pi-custom");
    expect(env["CLAUDE_CONFIG_DIR"]).toBeUndefined();
    expect(env["GH_TOKEN"]).toBeUndefined();

    expect(parseDirectChatLine(JSON.stringify({ type: "session", id: "pi-123" }), "pi")).toEqual([{ kind: "session_id", sessionId: "pi-123" }]);
    expect(parseDirectChatLine(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Done." } }), "pi")).toEqual([{ kind: "text_delta", delta: "Done." }]);
    expect(parseDirectChatLine(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "src/index.ts" } }), "pi")).toEqual([
      { kind: "tool", id: "t1", name: "Read", detail: "src/index.ts", status: "running" },
    ]);
    expect(parseDirectChatLine(JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", isError: true }), "pi")).toEqual([
      { kind: "tool_status", id: "t1", status: "error" },
    ]);
    // Mid-run turn_end with toolResults must not prematurely complete the turn.
    const midTurn = parseDirectChatLine(JSON.stringify({ type: "turn_end", message: { stopReason: "toolUse", usage: { input: 100, output: 20 } }, toolResults: [{ id: "t1" }] }), "pi");
    expect(midTurn.some(e => e.kind === "completed")).toBe(false);
    expect(midTurn.some(e => e.kind === "usage")).toBe(true);
    // Final agent_end completes the turn.
    expect(parseDirectChatLine(JSON.stringify({ type: "agent_end", messages: [] }), "pi")).toEqual([{ kind: "completed" }]);
    expect(parseDirectChatLine(JSON.stringify({ type: "error", message: "Provider rate limited" }), "pi")).toEqual([{ kind: "failed", message: "Provider rate limited" }]);

    // Catalog reads ~/.pi/agent/settings.json and models.json safely.
    const fakeHome = tempDir("pi-home-");
    const piDir = join(fakeHome, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4", enabledModels: ["openai/gpt-5"] }));
    writeFileSync(join(piDir, "models.json"), JSON.stringify({ providers: { google: { models: [{ id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", contextWindow: 1_000_000 }] } } }));
    const piModels = readPiConfiguredModels(fakeHome, {});
    expect(piModels.map(m => m.id)).toEqual(["default", "anthropic/claude-sonnet-4", "openai/gpt-5", "google/gemini-2.5-pro"]);
    expect(piModels[0]?.label).toBe("Pi Default");
    expect(piModels[3]?.contextWindow).toBe(1_000_000);
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ enabledModels: ["openai/gpt-5"] }));
    const withoutDefault = readPiConfiguredModels(fakeHome, {});
    expect(withoutDefault.map(m => m.id)).toEqual(["openai/gpt-5", "google/gemini-2.5-pro"]);

    expect(listDirectChatSubscriptionModels(undefined, fakeHome).filter(m => m.provider === "pi")[0]?.id).toBe("openai/gpt-5");
  });

  test("detects pi on PATH via auth.json or provider API key env without executing it, and supports task handoff to pi", async () => {
    const root = tempDir("pi-detect-");
    const bin = join(root, "bin");
    const home = join(root, "home");
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });

    // Not installed
    const empty = await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: 2_000 });
    expect(empty.agents.find(a => a.id === "pi")).toMatchObject({ state: "not-installed", name: "Pi" });
    expect(agentSetupOf("pi")).toMatchObject({ install: "npm install -g @mariozechner/pi-coding-agent", signIn: "pi /login" });

    // Installed, signed out (marker script ensures pi is never executed during detection)
    const marker = join(root, "pi-ran");
    writeFileSync(join(bin, "pi"), `#!/bin/sh\n: > '${marker}'\n`);
    chmodSync(join(bin, "pi"), 0o755);
    const signedOut = await detectAgents({ env: { PATH: bin, HOME: home }, home, timeoutMs: 2_000 });
    expect(signedOut.agents.find(a => a.id === "pi")).toMatchObject({ state: "signed-out", signIn: "pi /login" });

    // Signed in via API key env
    const viaKey = await detectAgents({ env: { PATH: bin, HOME: home, ANTHROPIC_API_KEY: "present" }, home, timeoutMs: 2_000 });
    expect(viaKey.agents.find(a => a.id === "pi")).toMatchObject({ state: "signed-in", how: "API key" });

    // Signed in via PI_CODING_AGENT_DIR/auth.json
    const customPiDir = join(root, "custom-pi");
    mkdirSync(customPiDir, { recursive: true });
    writeFileSync(join(customPiDir, "auth.json"), `{"anthropic":{"apiKey":"sk-ant-never-read"}}`);
    const viaFile = await detectAgents({ env: { PATH: bin, HOME: home, PI_CODING_AGENT_DIR: customPiDir }, home, timeoutMs: 2_000 });
    expect(viaFile.agents.find(a => a.id === "pi")).toMatchObject({ state: "signed-in", how: "custom folder" });
    expect(JSON.stringify(viaFile)).not.toContain("sk-ant-never-read");

    // Pi builds tasks once it is set up to build in the project: here it isn't, so a handoff to it says so and
    // changes nothing, and Pi isn't offered as this task's handoff target. Direct Chat still hands off to Pi.
    const store = openStore(":memory:");
    try {
      const now = new Date("2026-12-02T12:00:00.000Z");
      store.createTask({ id: "t-pi-handoff", title: "Hand off to Pi" }, now);
      const preview = previewTaskHandoff(store, "t-pi-handoff", { now });
      expect(preview?.readyAgents.map(one => one.id)).not.toContain("pi");
      const res = executeTaskHandoff(store, { taskId: "t-pi-handoff", toAgent: "pi", toModel: "default", note: "Continue with Pi.", by: "alex", now });
      expect(res).toMatchObject({ ok: false, reason: "not-configured" });
      if (!res.ok) expect(res.error).toContain("Settings → Models");
      expect(store.lookupRef("t-pi-handoff")?.agentProvider).toBeNull();
    } finally {
      store.close();
    }
  });
});

describe("Mid-turn in-chat harness switching (Claude -> Codex, Claude -> Pi) & WebUI/HTTP", () => {
  // Pi chats start only with a sign-in in Pi's own folder (agent-detect.ts, direct-host.ts): this file's HOME is its own.
  beforeEach(() => {
    const piDir = join(process.env["HOME"]!, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    writeFileSync(join(piDir, "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "pi-access", refresh: "pi-refresh", expires: 1 } }), { mode: 0o600 });
    // Its own default model, which a chat on Pi's "default" runs (pi-build.ts).
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }));
  });
  const dirs: string[] = [];
  const tempDir = (p = "dc-switch-") => mkTempDir(dirs, p);
  afterEach(() => cleanTempDirs(dirs));

  test("DirectChatHost creates and runs a Pi thread, survives restart via sidecar, and drains Pi JSONL logs", async () => {
    const root = tempDir("dc-pi-");
    const repo = makeGitRepo(root);
    const dbPath = join(root, "state.db");
    const stateRoot = join(root, "state");
    const custody = new FakeCustody();
    let capturedArgs: string[] = [];
    let logPath = "";

    const storeA = openStore(dbPath);
    const hostA = new DirectChatHost(storeA, {
      stateRoot,
      custody,
      bootId: () => "boot-pi",
      locateBinary: () => "/fake/pi",
      testOnlyInProcessLaunch: true,
      spawnTurn: i => {
        capturedArgs = i.args;
        logPath = i.logPath;
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, [
          JSON.stringify({ type: "session", id: "pi-session-99" }),
          JSON.stringify({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls -la" } }),
          JSON.stringify({ type: "tool_execution_end", toolCallId: "call-1", toolName: "bash", isError: false }),
          JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "Pi inspected the repo." } }),
          JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", usage: { input: 250, output: 80, cost: { total: 0.01 } } }] }),
        ].join("\n") + "\n", { mode: 0o600 });
        const pid = fakePid(201);
        custody.add(pid, pid, "s-pi-1");
        return { pid, pgid: pid, startIdentity: "s-pi-1" };
      },
    });

    const created = await hostA.createThread({
      owner: "alex",
      localGeneration: 1,
      accountGeneration: 1,
      requestId: "1".repeat(32),
      repo,
      provider: "pi",
      modelId: "anthropic/claude-sonnet-4",
      effort: "high",
      prompt: "Inspect repo with Pi",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.thread.provider).toBe("pi");
    expect(capturedArgs.slice(0, 2 + PI_CHAT_ISOLATION_ARGV.length + 1)).toEqual(["--mode", "json", ...PI_CHAT_ISOLATION_ARGV, "-p"]);
    expect(capturedArgs).toEqual(expect.arrayContaining(["--model", "anthropic/claude-sonnet-4", "--thinking", "high"]));
    hostA.close();
    storeA.close();

    // Reopen fresh store + host to verify Pi provider persistence across restart.
    const storeB = openStore(dbPath);
    const hostB = new DirectChatHost(storeB, {
      stateRoot,
      custody,
      bootId: () => "boot-pi",
      locateBinary: () => "/fake/pi",
      testOnlyInProcessLaunch: true,
      spawnTurn: () => { throw new Error("unused"); },
    });
    try {
      custody.kill(fakePid(201));
      hostB.reconcileRunningTurns();
      const detail = hostB.getThread("alex", created.thread.id)!;
      expect(detail.thread.provider).toBe("pi");
      expect(detail.thread.providerSessionId).toBe("pi-session-99");
      expect(detail.running).toBe(false);
      expect(detail.turns[0]?.status).toBe("completed");
      expect(detail.turns[0]?.assistantText).toBe("Pi inspected the repo.");
      expect(detail.turns[0]?.tools[0]).toMatchObject({ id: "call-1", name: "Run", detail: "ls -la", status: "done" });
      expect(detail.turns[0]?.usage).toMatchObject({ inputTokens: 250, outputTokens: 80, costUsd: 0.01 });
      expect(logPath).toContain(created.thread.id);
    } finally {
      hostB.close();
      storeB.close();
    }
  });

  test("queues mid-turn Claude -> Codex switch without aborting active turn, applies on settle, and injects Handoff Packet on next turn", async () => {
    const root = tempDir("dc-midturn-codex-");
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 300;
    const spawned: Array<{ binary: string; args: string[]; logPath: string }> = [];

    const host = new DirectChatHost(store, {
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: p => `/fake/${p}`,
      testOnlyInProcessLaunch: true,
      spawnTurn: i => {
        spawned.push({ binary: i.binary, args: i.args, logPath: i.logPath });
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });

    try {
      const started = await host.createThread({
        owner: "alex",
        localGeneration: 1,
        accountGeneration: 1,
        requestId: "a".repeat(32),
        repo,
        provider: "claude",
        modelId: "opus",
        prompt: "Draft the parser module",
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      // Switch to Codex MID-TURN while Claude is still running!
      const sw = host.switchModel({
        owner: "alex",
        threadId: started.thread.id,
        provider: "codex",
        modelId: "gpt-6-astra",
        effort: "xhigh",
      });
      expect(sw.ok).toBe(true);
      if (!sw.ok) return;
      expect(sw.queued).toBe(true);
      expect(sw.queuedSwitch).toEqual({
        provider: "codex",
        modelId: "gpt-6-astra",
        effort: "xhigh",
        fromProvider: "claude",
      });
      // Active turn must NOT have been signaled/aborted!
      expect(custody.signaled).toHaveLength(0);
      expect(host.getThread("alex", started.thread.id)?.running).toBe(true);
      expect(host.getThread("alex", started.thread.id)?.thread.provider).toBe("claude");
      expect(host.getThread("alex", started.thread.id)?.queuedSwitch).toMatchObject({ provider: "codex", modelId: "gpt-6-astra" });

      // Claude writes a file and finishes its turn cleanly.
      writeFileSync(join(started.thread.clonePath, "parser.ts"), "export const parsed = true;\n");
      appendFileSync(
        spawned[0]!.logPath,
        `${JSON.stringify({ type: "system", subtype: "init", session_id: "claude-sess-1" })}\n${JSON.stringify({ type: "result", subtype: "success", result: "Drafted parser.ts." })}\n`,
      );
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();

      // Switch must now be applied cleanly, providerSessionId reset, queuedSwitch cleared!
      const afterSettle = host.getThread("alex", started.thread.id)!;
      expect(afterSettle.running).toBe(false);
      expect(afterSettle.queuedSwitch).toBeNull();
      expect(afterSettle.thread.provider).toBe("codex");
      expect(afterSettle.thread.modelId).toBe("gpt-6-astra");
      expect(afterSettle.thread.effort).toBe("xhigh");
      expect(afterSettle.thread.providerSessionId).toBeNull();
      expect(afterSettle.turns[0]?.status).toBe("completed");
      expect(afterSettle.turns[0]?.assistantText).toContain("Drafted parser.ts.");

      // Next turn runs on Codex with switchedFromProvider = "claude" and full Handoff Packet!
      const next = await host.sendMessage({
        owner: "alex",
        threadId: started.thread.id,
        requestId: "b".repeat(32),
        prompt: "Add unit tests for parser.ts",
      });
      expect(next.ok).toBe(true);
      if (!next.ok) return;
      expect(next.turn.switchedFromProvider).toBe("claude");
      expect(spawned[1]?.binary).toBe("/fake/codex");
      const codexPrompt = spawned[1]!.args.at(-1)!;
      expect(codexPrompt).toContain("[Agent Handoff Packet v1]");
      expect(codexPrompt).toContain("Relay: claude -> codex");
      expect(codexPrompt).toContain("parser.ts");
      expect(codexPrompt).toContain("Drafted parser.ts.");
      expect(codexPrompt).toContain("Add unit tests for parser.ts");
    } finally {
      host.close();
      store.close();
    }
  });

  test("queues mid-turn Claude -> Pi switch + queuedFollowUp and auto-dispatches follow-up on Pi when active turn settles", async () => {
    const root = tempDir("dc-midturn-pi-");
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 350;
    const spawned: Array<{ binary: string; args: string[]; logPath: string }> = [];

    const host = new DirectChatHost(store, {
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: p => `/fake/${p}`,
      testOnlyInProcessLaunch: true,
      spawnTurn: i => {
        spawned.push({ binary: i.binary, args: i.args, logPath: i.logPath });
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });

    try {
      const started = await host.createThread({
        owner: "alex",
        localGeneration: 1,
        accountGeneration: 1,
        requestId: "c".repeat(32),
        repo,
        provider: "claude",
        modelId: "opus",
        prompt: "Scaffold CLI handler",
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      // Queue mid-turn switch to Pi + queued follow-up message while Claude is running.
      const sw = host.switchModel({ owner: "alex", threadId: started.thread.id, provider: "pi", modelId: "default", effort: "high" });
      expect(sw.ok && sw.queued).toBe(true);
      const qMsg = await host.sendMessage({
        owner: "alex",
        threadId: started.thread.id,
        requestId: "d".repeat(32),
        prompt: "Now polish with Pi",
        queueIfRunning: true,
      });
      expect(qMsg.ok && "queued" in qMsg && qMsg.queued).toBe(true);

      const mid = host.getThread("alex", started.thread.id)!;
      expect(mid.queuedSwitch).toMatchObject({ provider: "pi", modelId: "default", fromProvider: "claude" });
      expect(mid.queuedFollowUp).toMatchObject({ prompt: "Now polish with Pi" });

      // Finish Claude's turn -> switch to Pi applies AND queued follow-up starts on Pi automatically!
      appendFileSync(spawned[0]!.logPath, `${JSON.stringify({ type: "result", subtype: "success", result: "Scaffold complete." })}\n`);
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();
      await host.drainPendingCleanups();

      const after = host.getThread("alex", started.thread.id)!;
      expect(after.queuedSwitch).toBeNull();
      expect(after.queuedFollowUp).toBeNull();
      expect(after.thread.provider).toBe("pi");
      expect(after.turns).toHaveLength(2);
      expect(after.turns[1]?.switchedFromProvider).toBe("claude");
      expect(after.turns[1]?.userPrompt).toBe("Now polish with Pi");
      expect(spawned[1]?.binary).toBe("/fake/pi");
      expect(spawned[1]?.args.slice(0, 2)).toEqual(["--mode", "json"]);
      const piPrompt = spawned[1]?.args[spawned[1].args.indexOf("-p") + 1];
      expect(piPrompt).toContain("[Agent Handoff Packet v1]");
      expect(piPrompt).toContain("Relay: claude -> pi");
      expect(piPrompt).toContain("Now polish with Pi");
    } finally {
      host.close();
      store.close();
    }
  });

  test("messages typed while the agent works are never lost: they join, survive a restart, and a stop holds them for the next send", async () => {
    const root = tempDir("dc-queue-keep-");
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 450;
    const spawned: Array<{ binary: string; args: string[]; logPath: string }> = [];
    const seams = {
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: (p: string) => `/fake/${p}`,
      testOnlyInProcessLaunch: true,
      spawnTurn: (i: { binary: string; args: string[]; logPath: string }) => {
        spawned.push({ binary: i.binary, args: i.args, logPath: i.logPath });
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    };
    const host = new DirectChatHost(store, seams);
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "c".repeat(32), repo, provider: "claude", modelId: "opus", prompt: "Scaffold CLI handler" });
      if (!started.ok) throw new Error(started.error);
      const id = started.thread.id;
      const queue = (requestId: string, prompt: string) => host.sendMessage({ owner: "alex", threadId: id, requestId, prompt, queueIfRunning: true });

      // Two messages while the agent works: the second joins the first; a repeated send changes nothing.
      expect(await queue("d".repeat(32), "Also add a --json flag")).toMatchObject({ ok: true, queued: true });
      expect(await queue("e".repeat(32), "And a test for it")).toMatchObject({ ok: true, queued: true });
      expect(await queue("d".repeat(32), "Also add a --json flag")).toMatchObject({ ok: true, queued: true });
      expect(host.getThread("alex", id)!.queuedFollowUp).toMatchObject({ prompt: "Also add a --json flag\n\nAnd a test for it", held: null });

      // Toolroll restarts: the queue is still there.
      const restarted = new DirectChatHost(store, seams);
      expect(restarted.getThread("alex", id)!.queuedFollowUp).toMatchObject({ prompt: "Also add a --json flag\n\nAnd a test for it" });
      restarted.close();

      // The person stops the agent: the messages aren't sent on their own, and aren't dropped.
      host.stopThread("alex", id);
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();
      await host.drainPendingCleanups();
      const stopped = host.getThread("alex", id)!;
      expect(stopped.turns).toHaveLength(1);
      expect(stopped.queuedFollowUp?.held).toContain("You stopped the agent");

      // The next message carries them, oldest first.
      const next = await host.sendMessage({ owner: "alex", threadId: id, requestId: "f".repeat(32), prompt: "Then run the tests" });
      expect(next.ok).toBe(true);
      const after = host.getThread("alex", id)!;
      expect(after.queuedFollowUp).toBeNull();
      expect(after.turns.at(-1)?.userPrompt).toBe("Also add a --json flag\n\nAnd a test for it\n\nThen run the tests");
    } finally {
      host.close();
      store.close();
    }
  });

  test("a queue leaves only inside the turn that carries it: retries never drop or resend it, and messages typed meanwhile stay", async () => {
    const root = tempDir("dc-queue-carry-");
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 470;
    const spawned: Array<{ binary: string; args: string[]; logPath: string }> = [];
    // The fence is set up before each fenced turn; a test can hold that step open (the window a queue goes out in).
    let gate: Promise<void> | null = null;
    const seams = {
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: (p: string) => `/fake/${p}`,
      fenceTurn: async () => { if (gate !== null) await gate; return { unfenced: true as const }; },
      testOnlyInProcessLaunch: true,
      spawnTurn: (i: { binary: string; args: string[]; logPath: string }) => {
        spawned.push({ binary: i.binary, args: i.args, logPath: i.logPath });
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    };
    const host = new DirectChatHost(store, seams);
    const ids = (c: string) => c.repeat(32);
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: ids("1"), repo, provider: "claude", modelId: "opus", prompt: "Scaffold CLI handler" });
      if (!started.ok) throw new Error(started.error);
      const id = started.thread.id;
      const queue = (requestId: string, prompt: string) => host.sendMessage({ owner: "alex", threadId: id, requestId, prompt, queueIfRunning: true });
      const finish = async (logIndex: number, pid: number) => {
        appendFileSync(spawned[logIndex]!.logPath, `${JSON.stringify({ type: "result", subtype: "success", result: "Done." })}\n`);
        custody.kill(pid);
        host.reconcileRunningTurns();
        await host.drainPendingCleanups();
      };

      // Stopped with a message queued: it is held. Retrying the first message (already sent) changes nothing.
      await queue(ids("2"), "Held message");
      host.stopThread("alex", id);
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();
      await host.drainPendingCleanups();
      const retried = await host.sendMessage({ owner: "alex", threadId: id, requestId: ids("1"), prompt: "Scaffold CLI handler" });
      expect(retried).toMatchObject({ ok: true, created: false });
      expect(host.getThread("alex", id)!.queuedFollowUp).toMatchObject({ prompt: "Held message", held: expect.stringContaining("You stopped the agent") });

      // The next message carries it; retrying the held message afterwards hands back that turn instead of sending it again.
      const carried = await host.sendMessage({ owner: "alex", threadId: id, requestId: ids("3"), prompt: "Go on" });
      if (!carried.ok) throw new Error(carried.error);
      expect(carried.turn.userPrompt).toBe("Held message\n\nGo on");
      expect(host.getThread("alex", id)!.queuedFollowUp).toBeNull();
      expect(await queue(ids("2"), "Held message")).toMatchObject({ ok: true, created: false, turn: { id: carried.turn.id } });

      // Two messages queue while it works and go out together; retrying the second hands back their turn.
      await queue(ids("4"), "First queued");
      await queue(ids("5"), "Second queued");
      let open: () => void = () => {};
      gate = new Promise<void>(resolve => { open = resolve; });
      appendFileSync(spawned.at(-1)!.logPath, `${JSON.stringify({ type: "result", subtype: "success", result: "Done." })}\n`);
      custody.kill(carried.turn.pid!);
      host.reconcileRunningTurns();
      // While the queue is on its way out (its fence is being set up), a new message joins the queue instead of racing it.
      expect(await queue(ids("6"), "Typed meanwhile")).toMatchObject({ ok: true, queued: true });
      open();
      gate = null;
      await host.drainPendingCleanups();
      const sent = host.getThread("alex", id)!;
      const dispatched = sent.turns.at(-1)!;
      expect(dispatched.userPrompt).toBe("First queued\n\nSecond queued");
      expect(sent.queuedFollowUp).toMatchObject({ prompt: "Typed meanwhile", held: null });
      expect(await queue(ids("5"), "Second queued")).toMatchObject({ ok: true, created: false, turn: { id: dispatched.id } });

      // The message typed meanwhile goes out after that turn, on its own.
      await finish(spawned.length - 1, dispatched.pid!);
      const last = host.getThread("alex", id)!;
      expect(last.turns.at(-1)!.userPrompt).toBe("Typed meanwhile");
      expect(last.queuedFollowUp).toBeNull();

      // A restart while a queue is waiting with no turn running shows it held, for the next message.
      await queue(ids("7"), "Left behind");
      const restarted = new DirectChatHost(store, seams);
      custody.kill(last.turns.at(-1)!.pid!);
      expect(restarted.getThread("alex", id)!.queuedFollowUp).toMatchObject({ prompt: "Left behind" });
      restarted.close();
    } finally {
      host.close();
      store.close();
    }
  });

  test("a held message retried sends once; a launch that fails keeps the queue held; a queue saved before parts keeps every id", async () => {
    const root = tempDir("dc-queue-edges-");
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 520;
    let failLaunch = false;
    const spawned: Array<{ logPath: string; pid: number }> = [];
    const seams = {
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: (p: string) => `/fake/${p}`,
      testOnlyInProcessLaunch: true,
      spawnTurn: (i: { binary: string; args: string[]; logPath: string }) => {
        if (failLaunch) throw new Error("no such file");
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        spawned.push({ logPath: i.logPath, pid });
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    };
    const ids = (c: string) => c.repeat(32);
    let host = new DirectChatHost(store, seams);
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: ids("1"), repo, provider: "claude", modelId: "opus", prompt: "Start" });
      if (!started.ok) throw new Error(started.error);
      const id = started.thread.id;
      const queue = (requestId: string, prompt: string) => host.sendMessage({ owner: "alex", threadId: id, requestId, prompt, queueIfRunning: true });
      const settle = async (pid: number, result: boolean) => {
        if (result) appendFileSync(spawned.at(-1)!.logPath, `${JSON.stringify({ type: "result", subtype: "success", result: "Done." })}\n`);
        custody.kill(pid);
        host.reconcileRunningTurns();
        await host.drainPendingCleanups();
      };

      // Held, then its own send retried (the answer was lost): it goes out once.
      await queue(ids("2"), "Held message");
      host.stopThread("alex", id);
      await settle(started.turn.pid!, false);
      const retried = await queue(ids("2"), "Held message");
      if (!retried.ok || !("turn" in retried)) throw new Error(JSON.stringify(retried));
      expect(retried.turn.userPrompt).toBe("Held message");
      expect(host.getThread("alex", id)!.queuedFollowUp).toBeNull();

      // A queue whose send can't launch stays queued, held, and its ids stay free for the next send.
      await queue(ids("3"), "Will fail to launch");
      failLaunch = true;
      await settle(retried.turn.pid!, true);
      expect(host.getThread("alex", id)!.queuedFollowUp).toMatchObject({ prompt: "Will fail to launch", held: expect.stringContaining("couldn't be sent") });
      failLaunch = false;
      const next = await host.sendMessage({ owner: "alex", threadId: id, requestId: ids("4"), prompt: "Try again" });
      if (!next.ok) throw new Error(next.error);
      expect(next.turn.userPrompt).toBe("Will fail to launch\n\nTry again");
      expect(await queue(ids("3"), "Will fail to launch")).toMatchObject({ ok: true, created: false, turn: { id: next.turn.id } });

      // A queue saved before `parts` (prompt + requestIds): every id is carried with it.
      await settle(next.turn.pid!, true);
      host.close();
      const file = join(root, "state", "direct-chat", "queued-follow-ups.json");
      writeFileSync(file, JSON.stringify({ [id]: { owner: "alex", requestId: ids("5"), prompt: "Old A\n\nOld B", queuedAt: new Date().toISOString(), requestIds: [ids("5"), ids("6")], held: "You stopped the agent before your queued message went out. It goes out with your next message." } }));
      host = new DirectChatHost(store, seams);
      const carried = await host.sendMessage({ owner: "alex", threadId: id, requestId: ids("7"), prompt: "And this" });
      if (!carried.ok) throw new Error(carried.error);
      expect(carried.turn.userPrompt).toBe("Old A\n\nOld B\n\nAnd this");
      expect(await queue(ids("6"), "Old B")).toMatchObject({ ok: true, created: false, turn: { id: carried.turn.id } });
    } finally {
      host.close();
      store.close();
    }
  });

  test("HTTP /engine/direct-chats/:id/model, GET /engine/direct-chats/:id, and WebUI /direct-chats/:id expose Pi tabs, queued switch notice, and inline divider", async () => {
    const root = realpathSync(tempDir("dc-http-switch-"));
    const repo = makeGitRepo(root, "demo-app");
    const store = openStore(":memory:");
    const now = new Date();
    const op = addApprover(store, "alex", now);
    if (!op.ok) throw new Error("approver failed");
    declareNewInstallSolo(store, "alex", now);
    const custody = new FakeCustody();
    let pidSeq = 400;

    const server = createDecisionServer({
      store,
      evidenceRoot: join(root, "evidence"),
      repo,
      directChatSeams: {
        stateRoot: join(root, "state"),
        custody,
        bootId: () => "boot-http",
        locateBinary: p => `/fake/${p}`,
        testOnlyInProcessLaunch: true,
        spawnTurn: i => {
          mkdirSync(dirname(i.logPath), { recursive: true });
          writeFileSync(i.logPath, "", { mode: 0o600 });
          const pid = fakePid(pidSeq++);
          custody.add(pid, pid, `s-${pid}`);
          return { pid, pgid: pid, startIdentity: `s-${pid}` };
        },
      },
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const login = await sendHttp(port, "/login", "POST", { form: new URLSearchParams({ name: "alex", token: op.token }) });
      const cookie = login.headers["set-cookie"]!.map(c => c.split(";")[0]!).find(c => c.startsWith("standing-orders_session="))!;
      const page = await sendHttp(port, "/tasks/new", "GET", { cookie });
      const csrf = /name="csrf" value="((?:m[0-9a-f]{64})?[0-9a-f]{64})"/.exec(page.body)![1]!;

      // Direct Chats list page offers all 4 agents before starting!
      const listHtml = await sendHttp(port, "/direct-chats", "GET", { cookie });
      expect(listHtml.status).toBe(200);
      expect(listHtml.body).toContain("data-direct-chat-agents");
      for (const agent of ["claude", "codex", "gemini", "pi"]) {
        expect(listHtml.body).toContain(`data-direct-chat-agent="${agent}"`);
      }

      // Start Claude Direct Chat
      const startedRes = await sendHttp(port, "/engine/direct-chats", "POST", {
        cookie,
        form: new URLSearchParams({ csrf, project: repo, provider: "claude", model: "opus", request: "1".repeat(32), prompt: "Initial turn" }),
      });
      expect(startedRes.status, startedRes.body).toBe(200);
      const { threadId } = JSON.parse(startedRes.body) as { threadId: string };

      // Mid-turn switch to Pi while turn is running!
      const switchRes = await sendHttp(port, `/engine/direct-chats/${threadId}/model`, "POST", {
        cookie,
        form: new URLSearchParams({ csrf, provider: "pi", model: "default", effort: "high" }),
      });
      expect(switchRes.status, switchRes.body).toBe(200);
      expect(JSON.parse(switchRes.body)).toMatchObject({
        ok: true,
        queued: true,
        said: "Switching to Pi after this turn…",
        queuedSwitch: { provider: "pi", modelId: "default", effort: "high", fromProvider: "claude" },
      });

      // GET /engine/direct-chats/:id exposes queuedSwitch
      const detailJson = JSON.parse((await sendHttp(port, `/engine/direct-chats/${threadId}`, "GET", { cookie })).body) as {
        queuedSwitch: { provider: string; modelId: string } | null;
      };
      expect(detailJson.queuedSwitch).toMatchObject({ provider: "pi", modelId: "default" });

      // WebUI /direct-chats/:id shows the 4 tabs + "Switching to Pi after this turn…" indicator
      const detailHtml = await sendHttp(port, `/direct-chats/${threadId}`, "GET", { cookie });
      expect(detailHtml.status).toBe(200);
      expect(detailHtml.body).toContain("Switching to Pi after this turn…");
      expect(detailHtml.body).toContain(`data-direct-chat-agent="pi"`);

      // Stop turn -> queued switch to Pi applies -> send next message -> inline divider renders!
      await sendHttp(port, `/engine/direct-chats/${threadId}/stop`, "POST", { cookie, form: new URLSearchParams({ csrf }) });
      const turn2 = await sendHttp(port, `/engine/direct-chats/${threadId}/messages`, "POST", {
        cookie,
        form: new URLSearchParams({ csrf, request: "2".repeat(32), prompt: "Continue on Pi" }),
      });
      expect(turn2.status, turn2.body).toBe(200);

      const detailAfterHtml = await sendHttp(port, `/direct-chats/${threadId}`, "GET", { cookie });
      expect(detailAfterHtml.body).toContain("Switched from Claude → Pi");
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  });
});
