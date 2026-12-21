/**
 * Tests for item 5: Claude's background work reports back.
 * Covers chat-turn.ts stdin prompt + background_tasks_changed lifecycle,
 * direct-host.ts multi-result accumulation, progress text, interrupting background-only work,
 * and cumulative budget accounting.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { openStore, type Store } from "../store.js";
import { cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { directChatCapArgs } from "./chat-spend.js";
import { runChatTurn, type ChatTurnSpec } from "./chat-turn.js";
import type { CustodyIO, ProcRow } from "./custody.js";
import { DirectChatHost } from "./direct-host.js";
import { buildProviderCommand } from "./providers.js";

const T0 = new Date("2026-12-20T12:00:00.000Z");
const hex = (c: string) => c.repeat(32);

class ManualCustody implements CustodyIO {
  readonly platform: NodeJS.Platform = "darwin";
  readonly self = 1;
  readonly identityBound = true;
  readonly rows = new Map<number, ProcRow>();
  readonly signaled: Array<{ pid: number; sig: NodeJS.Signals }> = [];
  autoKillOnSigterm = false;
  add(pid: number, start = `s-${pid}`): void {
    this.rows.set(pid, { pid, ppid: 1, pgid: pid, uid: 501, start, zombie: false });
  }
  kill(pid: number): void { this.rows.delete(pid); }
  table(): ProcRow[] { return [...this.rows.values()]; }
  namespaceOf(): string | null { return null; }
  holdersOf(): number[] { return []; }
  bootId(): string | null { return "boot-1"; }
  readonly sleep = async (): Promise<void> => {};
  signal(targets: readonly { pid: number; start: string }[], sig: NodeJS.Signals) {
    const out = new Map<number, "sent" | "gone" | "changed">();
    for (const t of targets) {
      this.signaled.push({ pid: t.pid, sig });
      const row = this.rows.get(t.pid);
      if (!row) out.set(t.pid, "gone");
      else if (row.start !== t.start) out.set(t.pid, "changed");
      else {
        if (sig === "SIGKILL" || (sig === "SIGTERM" && this.autoKillOnSigterm)) this.rows.delete(t.pid);
        out.set(t.pid, "sent");
      }
    }
    return out;
  }
}

/** Creates an executable fake `claude` script backed by node for runChatTurn tests. */
function makeFakeClaude(dir: string, jsBody: string): string {
  const script = join(dir, "fake-claude.mjs");
  const bin = join(dir, "claude");
  writeFileSync(script, jsBody, { mode: 0o755 });
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

function makeTurnSpec(input: {
  store: Store;
  stateRoot: string;
  repo: string;
  binary: string;
  prompt: string;
  sessionId?: string | null;
  capMicrousd?: number | null;
}): { specPath: string; turnId: string; threadId: string } {
  const threadId = hex("a"), turnId = hex("b");
  const turnDir = join(input.stateRoot, "direct-chat", "turns", threadId);
  mkdirSync(turnDir, { recursive: true });
  const specPath = join(turnDir, `${turnId}.chat.json`);
  const ownedPath = join(turnDir, `${turnId}.owned.json`);
  const logPath = join(turnDir, `${turnId}.jsonl`);
  const stderrPath = join(turnDir, `${turnId}.stderr`);
  const stamp = T0.toISOString();
  input.store.handle.prepare(`INSERT INTO direct_chat_thread (id, owner, local_generation, account_generation, create_request_id, title, repo, clone_path, git_dir, config_sha256, diff_cache_json, is_legacy, branch, base_sha, provider, model_id, effort, provider_session_id, main_dirty_files, archived_at, created_at, updated_at)
    VALUES (?, 'alex', 1, 1, ?, 'BG test', ?, ?, NULL, NULL, NULL, 0, 'toolroll/chat-1', '0', 'claude', 'opus', '', ?, NULL, NULL, ?, ?)`).run(threadId, hex("c"), input.repo, input.repo, input.sessionId ?? null, stamp, stamp);
  input.store.handle.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, request_id, user_prompt, switched_from_provider, log_path, stderr_path, byte_offset, pid, start_identity, pgid, boot_id, status, stop_requested_at, assistant_text, error_text, created_at, finished_at)
    VALUES (?, ?, 1, ?, ?, NULL, ?, ?, 0, ?, ?, ?, 'boot-1', 'running', NULL, '', NULL, ?, NULL)`).run(turnId, threadId, hex("c"), input.prompt, logPath, stderrPath, process.pid, "s-test", process.pid, stamp);
  input.store.handle.prepare("INSERT INTO direct_chat_custody (turn_id) VALUES (?)").run(turnId);
  const owned = { temp: "", skills: null };
  const spec: ChatTurnSpec = {
    version: 1,
    provider: "claude",
    binary: input.binary,
    model: "opus",
    effort: null,
    prompt: input.prompt,
    sessionId: input.sessionId ?? null,
    capMicrousd: input.capMicrousd ?? null,
    cwd: input.repo,
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    secretEnv: [],
    fence: null,
    network: null,
    socketRoots: [],
    temp: null,
    home: null,
    tools: { turnId, threadId, person: "alex", repo: input.repo },
    untrusted: [input.repo],
    databaseFile: input.store.databaseFile()!,
    stateRoot: input.stateRoot,
    owned,
    notice: null,
  };
  writeFileSync(ownedPath, JSON.stringify(owned), { mode: 0o600 });
  writeFileSync(specPath, JSON.stringify(spec), { mode: 0o600 });
  return { specPath, turnId, threadId };
}

describe("Claude background work (item 5)", () => {
  const dirs: string[] = [];
  const tempDir = (p = "dc-bg-") => mkTempDir(dirs, p);
  afterEach(() => { cleanTempDirs(dirs); });

  test("buildProviderCommand with stdinPrompt omits prompt from argv and keeps --input-format stream-json, --resume, tools, and directChatCapArgs", () => {
    const argv = buildProviderCommand({
      provider: "claude",
      modelId: "opus",
      effort: "high",
      prompt: "SUPER_SECRET_PROMPT_NOT_IN_ARGV",
      sessionId: "sess-123",
      toolArgv: ["--mcp-config", "/tmp/tools.json"],
      stdinPrompt: true,
    });
    expect(argv).toContain("--input-format");
    expect(argv[argv.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(argv).toContain("--output-format");
    expect(argv).toContain("--resume");
    expect(argv).toContain("sess-123");
    expect(argv).toContain("--mcp-config");
    expect(argv.join(" ")).not.toContain("SUPER_SECRET_PROMPT_NOT_IN_ARGV");
    expect(argv).not.toContain("--");
    const capped = directChatCapArgs("claude", argv, 2_500_000);
    expect(capped).not.toBeNull();
    expect(capped).toContain("--max-budget-usd");
    expect(capped![capped!.indexOf("--max-budget-usd") + 1]).toBe("2.500000");
  });

  test("chat-turn.ts sends prompt on stdin, keeps stdin open during background work, receives second result, then closes stdin", async () => {
    const root = tempDir("dc-bg-turn-"), repo = makeGitRepo(root), stateRoot = join(root, "state");
    const store = openStore(join(root, "state.db"));
    const recordPath = join(root, "observed.json");
    const fakeClaude = makeFakeClaude(root, `
      import { writeFileSync } from "node:fs";
      let buf = "";
      let stdinEndedBeforeSecond = false;
      let stdinEndedAtAll = false;
      const lines = [];
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", chunk => {
        buf += chunk;
        for (;;) {
          const nl = buf.indexOf("\\n");
          if (nl < 0) break;
          lines.push(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (lines.length === 1) {
            // Answer 1 + pending background task + result 1.
            process.stdout.write(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-1", task_type: "bash", description: "Run suite" }] }) + "\\n");
            process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "Started suite.", total_cost_usd: 0.05 }) + "\\n");
            // guard: bound simulated background work delay before fake claude emits completion
            setTimeout(() => {
              if (stdinEndedAtAll) stdinEndedBeforeSecond = true;
              process.stdout.write(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [] }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Suite passed." }] } }) + "\\n");
              process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "Suite passed.", total_cost_usd: 0.12 }) + "\\n");
            }, 80);
          }
        }
      });
      process.stdin.on("end", () => {
        stdinEndedAtAll = true;
        writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({ argv: process.argv.slice(2), lines, stdinEndedBeforeSecond, stdinEndedAtAll }));
        process.exit(0);
      });
    `);
    try {
      const { specPath } = makeTurnSpec({
        store, stateRoot, repo, binary: fakeClaude,
        prompt: "Run the suite in background",
        sessionId: "sess-prev",
        capMicrousd: 1_500_000,
      });
      const outChunks: string[] = [];
      const code = await runChatTurn(specPath, line => outChunks.push(JSON.stringify(line)));
      expect(code).toBe(0);
      expect(existsSync(recordPath)).toBe(true);
      const obs = JSON.parse(readFileSync(recordPath, "utf8")) as { argv: string[]; lines: string[]; stdinEndedBeforeSecond: boolean; stdinEndedAtAll: boolean };
      expect(obs.argv).toContain("--input-format");
      expect(obs.argv).toContain("--max-budget-usd");
      expect(obs.argv).toContain("--resume");
      expect(obs.argv.join(" ")).not.toContain("Run the suite in background");
      expect(obs.lines).toHaveLength(1);
      expect(JSON.parse(obs.lines[0]!)).toEqual({
        type: "user",
        message: { role: "user", content: [{ type: "text", text: "Run the suite in background" }] },
      });
      expect(obs.stdinEndedBeforeSecond).toBe(false);
      expect(obs.stdinEndedAtAll).toBe(true);
    } finally {
      store.close();
    }
  });

  test("chat-turn.ts ends stdin after emptyGraceMs if background task list empties with no new turn starting", async () => {
    const root = tempDir("dc-bg-grace-"), repo = makeGitRepo(root), stateRoot = join(root, "state");
    const store = openStore(join(root, "state.db"));
    const endedPath = join(root, "ended.json");
    const fakeClaude = makeFakeClaude(root, `
      import { writeFileSync } from "node:fs";
      let seen = false;
      let emptiedAt = 0;
      let stdinEndedBeforeEmpty = false;
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", () => {
        if (seen) return;
        seen = true;
        process.stdout.write(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-1", task_type: "bash", description: "Silent job" }] }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "Started silent job." }) + "\\n");
        // guard: bound simulated silent background task completion before emptying list
        setTimeout(() => {
          emptiedAt = Date.now();
          process.stdout.write(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [] }) + "\\n");
        }, 60);
      });
      process.stdin.on("end", () => {
        if (emptiedAt === 0) stdinEndedBeforeEmpty = true;
        writeFileSync(${JSON.stringify(endedPath)}, JSON.stringify({ stdinEndedBeforeEmpty, afterEmptyMs: emptiedAt === 0 ? -1 : Date.now() - emptiedAt }));
        process.exit(0);
      });
    `);
    try {
      const { specPath } = makeTurnSpec({ store, stateRoot, repo, binary: fakeClaude, prompt: "Start silent job" });
      const code = await runChatTurn(specPath, () => {}, { emptyGraceMs: 140, idleMaxMs: 5_000 });
      expect(code).toBe(0);
      const obs = JSON.parse(readFileSync(endedPath, "utf8")) as { stdinEndedBeforeEmpty: boolean; afterEmptyMs: number };
      expect(obs.stdinEndedBeforeEmpty).toBe(false);
      expect(obs.afterEmptyMs).toBeGreaterThanOrEqual(110);
      expect(obs.afterEmptyMs).toBeLessThan(3_000);
    } finally {
      store.close();
    }
  });

  test("chat-turn.ts never holds a Claude turn past idleMaxMs without output", async () => {
    const root = tempDir("dc-bg-idle-"), repo = makeGitRepo(root), stateRoot = join(root, "state");
    const store = openStore(join(root, "state.db"));
    const fakeClaude = makeFakeClaude(root, `
      let seen = false;
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", () => {
        if (seen) return;
        seen = true;
        process.stdout.write(JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-stuck", task_type: "bash", description: "Stuck job" }] }) + "\\n");
        process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "Waiting forever." }) + "\\n");
      });
      // Ignore stdin end and stay alive until signaled so idleMaxMs must terminate it.
      setInterval(() => {}, 10_000);
    `);
    try {
      const { specPath } = makeTurnSpec({ store, stateRoot, repo, binary: fakeClaude, prompt: "Start stuck job" });
      const t0 = Date.now();
      const code = await runChatTurn(specPath, () => {}, { emptyGraceMs: 5_000, idleMaxMs: 200 });
      const elapsed = Date.now() - t0;
      expect(elapsed).toBeGreaterThanOrEqual(180);
      expect(elapsed).toBeLessThan(5_000);
      expect(typeof code).toBe("number");
    } finally {
      store.close();
    }
  });

  test("direct-host keeps turn running on first result while background work is pending, shows sanitized progress, keeps both answers, and counts cumulative budget once", async () => {
    const root = tempDir("dc-bg-host-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
    const at = T0.toISOString();
    store.handle.prepare("INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?)").run("claude", "claude-sonnet-5-5", "Claude Sonnet 5.5", 3, 15, at, at, at);
    const custody = new ManualCustody();
    let logPath = "";
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      billingSource: () => "api-key",
      spawnTurn: i => {
        logPath = i.logPath;
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(610);
        custody.add(pid);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider: "claude", modelId: "sonnet", prompt: "Run tests in background" });
      if (!started.ok) throw new Error(started.error);

      // Answer 1 + pending background task + Result 1 ($0.05).
      appendFileSync(logPath, [
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Started the test suite in the background." } } }),
        JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-1", task_type: "bash", description: "Run full test suite" }] }),
        JSON.stringify({ type: "result", is_error: false, result: "Started the test suite in the background.", total_cost_usd: 0.05, usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }),
      ].join("\n") + "\n");
      host.drainRunningTurnLogs();

      // Turn MUST stay running with background-work progress line!
      const mid = host.getThread("alex", started.thread.id)!;
      expect(mid.running).toBe(true);
      expect(mid.turns[0]?.status).toBe("running");
      expect(mid.turns[0]?.assistantText).toBe("Started the test suite in the background.");
      expect(host.progressOf(started.turn.id)?.activity).toBe("Waiting for background work: Run full test suite");
      // Spend charge stays reserved (not prematurely settled).
      expect(store.handle.prepare("SELECT state FROM direct_chat_spend WHERE turn_id = ?").get(started.turn.id)).toMatchObject({ state: "reserved" });

      // Background task finishes -> Answer 2 + Result 2 (cumulative total_cost_usd = $0.12!).
      appendFileSync(logPath, [
        JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [] }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "All 42 tests passed." } } }),
        JSON.stringify({ type: "result", is_error: false, result: "All 42 tests passed.", total_cost_usd: 0.12, usage: { input_tokens: 200, output_tokens: 80, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }),
      ].join("\n") + "\n");
      host.drainRunningTurnLogs();
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();

      const done = host.getThread("alex", started.thread.id)!;
      expect(done.running).toBe(false);
      expect(done.turns[0]?.status).toBe("completed");
      // Both answers kept in order; second never erases first!
      expect(done.turns[0]?.assistantText).toBe("Started the test suite in the background.\n\nAll 42 tests passed.");
      // Cumulative cost counted once ($0.12 = 120_000 microusd), tokens summed once (300 in, 120 out).
      expect(done.turns[0]?.usage).toMatchObject({ inputTokens: 300, outputTokens: 120, costUsd: 0.12 });
      expect(store.handle.prepare("SELECT state, settled_microusd, tokens_in, tokens_out FROM direct_chat_spend WHERE turn_id = ?").get(started.turn.id))
        .toEqual({ state: "settled", settled_microusd: 120_000, tokens_in: 300, tokens_out: 120 });
    } finally {
      host.close();
      store.close();
    }
  });

  test("sending a message while ONLY background work is pending ends turn 1 as completed (not stopped) and starts turn 2 noting ended jobs", async () => {
    const root = tempDir("dc-bg-interrupt-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
    const at = T0.toISOString();
    store.handle.prepare("INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?)").run("claude", "claude-sonnet-5-5", "Claude Sonnet 5.5", 3, 15, at, at, at);
    const custody = new ManualCustody();
    custody.autoKillOnSigterm = true;
    const spawned: Array<{ args: string[]; logPath: string; pid: number }> = [];
    let pidSeq = 640;
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      billingSource: () => "api-key",
      spawnTurn: i => {
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid);
        spawned.push({ args: i.args, logPath: i.logPath, pid });
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const t1 = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("2"), repo, provider: "claude", modelId: "sonnet", prompt: "Start long build" });
      if (!t1.ok) throw new Error(t1.error);

      appendFileSync(spawned[0]!.logPath, [
        JSON.stringify({ type: "system", subtype: "init", session_id: "sess-bg-1" }),
        JSON.stringify({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "bg-7", task_type: "bash", description: "Long webpack build" }] }),
        JSON.stringify({ type: "result", is_error: false, result: "Build started in background.", total_cost_usd: 0.05, usage: { input_tokens: 90, output_tokens: 30 } }),
      ].join("\n") + "\n");
      host.drainRunningTurnLogs();

      // Person sends a new message while ONLY background work is pending (even with queueIfRunning: true!).
      const t2 = await host.sendMessage({ owner: "alex", threadId: t1.thread.id, requestId: hex("3"), prompt: "Actually switch to Vite", queueIfRunning: true });
      expect(t2.ok).toBe(true);
      if (!t2.ok || "queued" in t2 && t2.queued) throw new Error("expected immediate next turn, not queued");

      const state = host.getThread("alex", t1.thread.id)!;
      expect(state.turns).toHaveLength(2);
      // Turn 1 ended as COMPLETED (not stopped!), Answer 1 kept, Result 1's spend settled cleanly at $0.05!
      expect(state.turns[0]?.status).toBe("completed");
      expect(state.turns[0]?.stopRequestedAt).toBeNull();
      expect(state.turns[0]?.assistantText).toBe("Build started in background.");
      expect(store.handle.prepare("SELECT state, settled_microusd FROM direct_chat_spend WHERE turn_id = ?").get(t1.turn.id))
        .toEqual({ state: "settled", settled_microusd: 50_000 });

      // Turn 2 started immediately with one added line naming the ended background job.
      expect(state.turns[1]?.userPrompt).toBe("Actually switch to Vite");
      const turn2Prompt = spawned[1]!.args.at(-1)!;
      expect(turn2Prompt).toContain("Long webpack build");
      expect(turn2Prompt).toContain("Actually switch to Vite");
      const toolrollLines = turn2Prompt.split("\n").filter(l => l.includes("Long webpack build"));
      expect(toolrollLines).toHaveLength(1);
    } finally {
      host.close();
      store.close();
    }
  });
});
