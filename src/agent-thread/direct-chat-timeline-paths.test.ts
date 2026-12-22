/**
 * Focused tests for:
 * 6. Words between steps stay (`timeline` on each turn, incremental while running, cached for finished turns, fallback when log gone).
 * 7. Paths people can read (clone path, realpath, /private prefix, file:// links and bare paths rewritten; outside paths untouched).
 */
import { appendFileSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { directChatDetailSchema } from "../contracts/engine-api.js";
import { openStore } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { DirectChatHost, rewriteClonePaths } from "./direct-host.js";

const hex = (c: string) => c.repeat(32);

describe("Direct Chat timeline (item 6) and clone path rewriting (item 7)", () => {
  const dirs: string[] = [];
  const tempDir = (p = "dc-tl-") => mkTempDir(dirs, p);
  afterEach(() => { cleanTempDirs(dirs); });

  test("item 6: keeps words between steps incrementally while running, caches on finish, reconstructs from saved log, and omits timeline when log is gone", async () => {
    const root = tempDir(), repo = makeGitRepo(root), dbPath = join(root, "state.db"), stateRoot = join(root, "state");
    const custody = new FakeCustody();
    let logPath = "";
    let pidSeq = 500;
    const makeHost = (store: ReturnType<typeof openStore>) => new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot,
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/agent",
      spawnTurn: i => {
        logPath = i.logPath;
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });

    const store = openStore(dbPath);
    const hostA = makeHost(store);
    let threadId = "";
    let turn1Id = "";
    try {
      const started = await hostA.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider: "claude", modelId: "opus", prompt: "Inspect README and run tests" });
      if (!started.ok) throw new Error(started.error);
      threadId = started.thread.id;
      turn1Id = started.turn.id;

      // Step 1: agent speaks, then calls Read tool (streaming + finalized assistant message).
      appendFileSync(logPath, [
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "First I'll read README.\nANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890" } } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", content_block: { type: "tool_use", id: "toolu_1", name: "Read" } } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "First I'll read README.\nANTHROPIC_API_KEY=sk-ant-api03-secretvalue1234567890" }, { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "README.md" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: false, content: "SECRET_TOOL_OUTPUT_NEVER_IN_TIMELINE" }] } }),
      ].join("\n") + "\n");
      hostA.drainRunningTurnLogs();

      const mid = hostA.getThread("alex", threadId)!;
      expect(mid.turns[0]?.timeline).toEqual([
        { kind: "text", text: "First I'll read README.\n[a line was hidden]" },
        { kind: "tool", id: "toolu_1" },
      ]);
      expect(JSON.stringify(mid.turns[0]?.timeline)).not.toContain("SECRET_TOOL_OUTPUT_NEVER_IN_TIMELINE");
      expect(JSON.stringify(mid.turns[0]?.timeline)).not.toContain("sk-ant-api03");

      // Step 2: agent speaks between tools, runs Bash, then writes final answer.
      appendFileSync(logPath, [
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Now running the tests." } } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", content_block: { type: "tool_use", id: "toolu_2", name: "Bash" } } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Now running the tests." }, { type: "tool_use", id: "toolu_2", name: "Bash", input: { command: "npm test" } }] } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_2", is_error: false, content: "RAW_BASH_STDOUT_SHOULD_NOT_APPEAR" }] } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "All tests pass." } } }),
        JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "All tests pass." }] } }),
        JSON.stringify({ type: "result", subtype: "success", result: "All tests pass." }),
      ].join("\n") + "\n");
      custody.kill(started.turn.pid!);
      hostA.reconcileRunningTurns();

      const done = hostA.getThread("alex", threadId)!;
      expect(done.turns[0]?.status).toBe("completed");
      // assistantText stays only the final answer.
      expect(done.turns[0]?.assistantText).toBe("All tests pass.");
      expect(done.turns[0]?.timeline).toEqual([
        { kind: "text", text: "First I'll read README.\n[a line was hidden]" },
        { kind: "tool", id: "toolu_1" },
        { kind: "text", text: "Now running the tests." },
        { kind: "tool", id: "toolu_2" },
        { kind: "text", text: "All tests pass." },
      ]);
      // Last text item equals assistantText when completed.
      const lastText = [...(done.turns[0]?.timeline ?? [])].reverse().find(i => i.kind === "text");
      expect(lastText).toEqual({ kind: "text", text: done.turns[0]?.assistantText });

      // Switch to Codex for turn 2 so we verify multi-provider reconstruction on a fresh host.
      expect(hostA.switchModel({ owner: "alex", threadId, provider: "codex", modelId: "gpt-6-astra" }).ok).toBe(true);
      const t2 = await hostA.sendMessage({ owner: "alex", threadId, requestId: hex("2"), prompt: "Check status" });
      if (!t2.ok) throw new Error(t2.error);
      const turn2Log = logPath;
      appendFileSync(turn2Log, [
        JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Checking git status." } }),
        JSON.stringify({ type: "item.started", item: { id: "cmd_1", type: "command_execution", command: "git status" } }),
        JSON.stringify({ type: "item.completed", item: { id: "cmd_1", type: "command_execution", command: "git status", exit_code: 0, aggregated_output: "DO_NOT_LEAK_TOOL_OUTPUT" } }),
        JSON.stringify({ type: "item.completed", item: { id: "m2", type: "agent_message", text: "Working tree is clean." } }),
        JSON.stringify({ type: "turn.completed" }),
      ].join("\n") + "\n");
      custody.kill(t2.turn.pid!);
      hostA.reconcileRunningTurns();
    } finally {
      hostA.close();
    }

    // Fresh host (cold cache): reconstructs both Claude turn 1 and Codex turn 2 from saved logs, then caches.
    const hostB = makeHost(store);
    try {
      const fromDisk = hostB.getThread("alex", threadId)!;
      expect(fromDisk.turns[0]?.timeline).toEqual([
        { kind: "text", text: "First I'll read README.\n[a line was hidden]" },
        { kind: "tool", id: "toolu_1" },
        { kind: "text", text: "Now running the tests." },
        { kind: "tool", id: "toolu_2" },
        { kind: "text", text: "All tests pass." },
      ]);
      expect(fromDisk.turns[1]?.timeline).toEqual([
        { kind: "text", text: "Checking git status." },
        { kind: "tool", id: "cmd_1" },
        { kind: "text", text: "Working tree is clean." },
      ]);
      expect(JSON.stringify(fromDisk.turns[1]?.timeline)).not.toContain("DO_NOT_LEAK_TOOL_OUTPUT");

      // Delete turn 1's log file: hostB still serves cached timeline; a cold hostC falls back to no timeline.
      rmSync(fromDisk.turns[0]!.logPath, { force: true });
      expect(hostB.getThread("alex", threadId)?.turns[0]?.timeline).toHaveLength(5);

      const hostC = makeHost(store);
      try {
        const afterDelete = hostC.getThread("alex", threadId)!;
        expect(afterDelete.turns[0]?.id).toBe(turn1Id);
        expect(afterDelete.turns[0]?.timeline).toBeUndefined();
        expect(afterDelete.turns[0]?.assistantText).toBe("All tests pass.");
      } finally {
        hostC.close();
      }
    } finally {
      hostB.close();
      store.close();
    }
  });

  test("item 7: rewrites clone paths (path, realpath, /private, file:// links, bare paths) in assistantText and timeline while leaving outside paths untouched", async () => {
    const root = tempDir("dc-path-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
    // Create a symlinked stateRoot so thread.clonePath differs from realpathSync(thread.clonePath).
    const realState = join(root, "real-state");
    const linkState = join(root, "link-state");
    mkdirSync(realState, { recursive: true });
    symlinkSync(realState, linkState);

    const custody = new FakeCustody();
    let logPath = "";
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: linkState,
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      spawnTurn: i => {
        logPath = i.logPath;
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(550);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("9"), repo, provider: "claude", modelId: "opus", prompt: "Explain code" });
      if (!started.ok) throw new Error(started.error);
      const clonePath = started.thread.clonePath;
      const realClone = realpathSync(clonePath);
      const altPrivate = realClone.startsWith("/private/") ? realClone.slice("/private".length) : `/private${realClone}`;
      const otherClone = join(dirname(realClone), "other-99999999");

      const midWords = `Reading [${clonePath}/src/a.ts](${clonePath}/src/a.ts#L1) and ${altPrivate}/src/b.ts#L2.`;
      const finalWords = [
        `See [handler](file://${realClone}/src/x.js#L5) and [alt](${altPrivate}/src/y.js#L9-L12).`,
        `Bare: ${clonePath}/README.md and file://${clonePath}/src/z.ts.`,
        `Outside stays: /etc/hosts and [other](${otherClone}/src/x.js) and [web](https://example.com${realClone}/src/x.js).`,
      ].join("\n");

      appendFileSync(logPath, [
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: midWords } } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", content_block: { type: "tool_use", id: "t1", name: "Read" } } }),
        JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: false }] } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "message_start" } }),
        JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: finalWords } } }),
        JSON.stringify({ type: "result", subtype: "success", result: finalWords }),
      ].join("\n") + "\n");
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();

      const detail = host.getThread("alex", started.thread.id)!;
      const turn = detail.turns[0]!;
      expect(turn.assistantText).toBe([
        "See [handler](src/x.js#L5) and [alt](src/y.js#L9-L12).",
        "Bare: README.md and src/z.ts.",
        `Outside stays: /etc/hosts and [other](${otherClone}/src/x.js) and [web](https://example.com${realClone}/src/x.js).`,
      ].join("\n"));
      expect(turn.timeline).toEqual([
        { kind: "text", text: "Reading [src/a.ts](src/a.ts#L1) and src/b.ts#L2." },
        { kind: "tool", id: "t1" },
        { kind: "text", text: turn.assistantText },
      ]);

      // Direct unit check on rewriteClonePaths with /private prefix both directions.
      expect(rewriteClonePaths("[f](file:///private/var/tmp/clones/c1/src/x.js#L5)", "/var/tmp/clones/c1")).toBe("[f](src/x.js#L5)");
      expect(rewriteClonePaths("[f](/var/tmp/clones/c1/src/x.js#L5)", "/private/var/tmp/clones/c1")).toBe("[f](src/x.js#L5)");

      // Contract schema accepts timeline items.
      const parsed = directChatDetailSchema.safeParse({
        version: 1,
        room: `direct-chat:${detail.thread.id}`,
        thread: {
          id: detail.thread.id, title: detail.thread.title, project: detail.thread.project, branch: detail.thread.branch,
          provider: detail.thread.provider, modelId: detail.thread.modelId, effort: detail.thread.effort,
          posture: { summary: "Runs commands without asking", detail: "detail", sandboxed: true },
          running: false, lastStatus: "completed", changedFilesCount: 0, mainDirtyFiles: [], usage: null,
          createdAt: detail.thread.createdAt, updatedAt: detail.thread.updatedAt,
        },
        turns: [{
          id: turn.id, seq: turn.seq, userPrompt: turn.userPrompt, switchedFromProvider: null, status: turn.status,
          assistantText: turn.assistantText, errorText: null, createdAt: turn.createdAt, finishedAt: turn.finishedAt,
          usage: null, tools: turn.tools, artifacts: [], timeline: turn.timeline,
        }],
        attachments: [],
        ships: [],
        diff: { changedFiles: [], diffText: "", dirty: false },
      });
      expect(parsed.success, JSON.stringify(parsed.error?.issues)).toBe(true);
    } finally {
      host.close();
      store.close();
    }
  });
});
