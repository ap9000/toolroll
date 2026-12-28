/**
 * Claude JSONL transcript follower tests (Requirement 8 item 3 & security guards):
 * - live turns, tool rows (running -> done/error), usage, changed-file callbacks
 * - partial lines, file rotation (new inode), truncation
 * - compacted sessions & resumed session pre-seeding (zero duplicates)
 * - Toolroll restart recovery (both with persisted cursor and with cursor lost)
 * - secret redaction on user, assistant, and tool input fields
 * - symlink, hardlink, symlinked-directory, and path-traversal refusals
 */
import { appendFileSync, linkSync, mkdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { cleanTempDirs, FakeCustody, makeGitRepo, mkTempDir } from "./agent-thread/_test-kit.js";
import { DirectChatHost } from "./agent-thread/direct-host.js";
import { openStore, shortWriterWait } from "./store.js";
import { claudeProjectFolder } from "./agent-fence.js";
import { fakePid } from "../test/fake-pid.js";
import {
  ClaudeTranscriptFollower,
  resolveClaudeProjectDir,
  safeOpenTranscript,
  transcriptStatePath,
} from "./session-view-transcript.js";

function projectDirFor(configDir: string, realClone: string): string {
  const slug = claudeProjectFolder("/", realClone).path.replace(/^\/+/, "");
  const dir = join(configDir, "projects", slug.split("/").pop()!);
  mkdirSync(dir, { recursive: true });
  return dir;
}

describe("ClaudeTranscriptFollower", () => {
  const dirs: string[] = [];
  const tempDir = (prefix = "sv-tx-") => mkTempDir(dirs, prefix);
  afterEach(() => cleanTempDirs(dirs));

  async function makeFixture() {
    const root = realpathSync(tempDir());
    const repo = makeGitRepo(root);
    const stateRoot = join(root, "state");
    const configDir = join(root, "claude-config");
    mkdirSync(configDir, { recursive: true });
    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot,
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      spawnTurn: i => {
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, `${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-1" })}\n${JSON.stringify({ type: "result", subtype: "success", result: "Initial reply" })}\n`);
        const pid = fakePid(700);
        custody.add(pid, pid, "start-700");
        return { pid, pgid: pid, startIdentity: "start-700" };
      },
    });
    const created = await host.createThread({
      owner: "alex",
      localGeneration: 1,
      accountGeneration: 1,
      requestId: "1".repeat(32),
      repo,
      provider: "claude",
      modelId: "claude-sonnet-4-6",
      prompt: "First chat turn",
    });
    if (!created.ok) throw new Error(created.error);
    custody.kill(fakePid(700));
    host.reconcileRunningTurns();
    const thread = host.getThreadRecord("alex", created.thread.id)!;
    const realClone = realpathSync(thread.clonePath);
    return { root, repo, stateRoot, configDir, store, host, thread, realClone };
  }

  test("ingests live user, assistant, tool_use/tool_result, usage, and handles partial lines cleanly", async () => {
    const { stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const pDir = projectDirFor(configDir, realClone);
      const txPath = join(pDir, "sess-1.jsonl");
      let fileSignals = 0;
      let settledSignals = 0;
      const follower = new ClaudeTranscriptFollower({
        store,
        stateRoot,
        threadId: thread.id,
        configDir,
        realClone,
        sessionId: "sess-1",
        onFilesMayHaveChanged: () => { fileSignals += 1; },
        onTurnSettled: () => { settledSignals += 1; },
      });

      // Write half a JSON line (no newline yet) -> must NOT parse or advance offset.
      const userLine = JSON.stringify({
        type: "user",
        uuid: "u-100",
        sessionId: "sess-1",
        timestamp: "2026-12-20T12:00:01.000Z",
        message: { role: "user", content: "Inspect main.ts" },
      });
      writeFileSync(txPath, userLine.slice(0, 40));
      expect(follower.poll()).toMatchObject({ advanced: false, turnsTouched: 0 });

      // Finish the line with newline -> creates turn row as the person's message.
      appendFileSync(txPath, userLine.slice(40) + "\n");
      expect(follower.poll()).toMatchObject({ advanced: true, turnsTouched: 1 });
      expect(follower.isBusy()).toBe(true);

      let detail = host.getThread("alex", thread.id)!;
      expect(detail.turns).toHaveLength(2);
      expect(detail.turns[1]!.userPrompt).toBe("Inspect main.ts");
      expect(detail.turns[1]!.status).toBe("running");

      // Stream tool_use -> tool row appears as 'running'.
      appendFileSync(txPath, JSON.stringify({
        type: "assistant",
        uuid: "a-101",
        sessionId: "sess-1",
        timestamp: "2026-12-20T12:00:02.000Z",
        message: {
          id: "msg-101",
          role: "assistant",
          stop_reason: "tool_use",
          content: [
            { type: "text", text: "Checking main.ts." },
            { type: "tool_use", id: "toolu_abc", name: "Bash", input: { command: "git status" } },
          ],
          usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 50 },
        },
      }) + "\n");
      expect(follower.poll().turnsTouched).toBe(1);
      detail = host.getThread("alex", thread.id)!;
      expect(detail.turns[1]!.tools).toEqual([
        expect.objectContaining({ id: "toolu_abc", name: "Bash", detail: "git status", status: "running" }),
      ]);
      expect(detail.turns[1]!.assistantText).toContain("Checking main.ts.");

      // Stream tool_result (error=false) -> tool row flips to 'done' and signals changed files.
      appendFileSync(txPath, JSON.stringify({
        type: "user",
        uuid: "u-102",
        sessionId: "sess-1",
        timestamp: "2026-12-20T12:00:03.000Z",
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_abc", is_error: false }],
        },
      }) + "\n");
      follower.poll();
      detail = host.getThread("alex", thread.id)!;
      expect(detail.turns[1]!.tools[0]!.status).toBe("done");
      expect(fileSignals).toBeGreaterThanOrEqual(1);

      // Final assistant message with stop_reason='end_turn' -> completes turn with usage.
      appendFileSync(txPath, JSON.stringify({
        type: "assistant",
        uuid: "a-103",
        sessionId: "sess-1",
        timestamp: "2026-12-20T12:00:04.000Z",
        message: {
          id: "msg-103",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "Everything is clean." }],
          usage: { input_tokens: 120, output_tokens: 30, cache_read_input_tokens: 60 },
        },
      }) + "\n");
      follower.poll();
      expect(follower.isBusy()).toBe(false);
      expect(settledSignals).toBe(1);
      detail = host.getThread("alex", thread.id)!;
      expect(detail.turns[1]!.status).toBe("completed");
      expect(detail.turns[1]!.assistantText).toContain("Everything is clean.");
      expect(detail.turns[1]!.usage?.outputTokens).toBe(50);
    } finally {
      host.close();
      store.close();
    }
  });

  test("a transcript rewritten in place (the same inode, no shorter) is read again from its start, without duplicates", async () => {
    const { stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const txPath = join(projectDirFor(configDir, realClone), "sess-1.jsonl");
      const line = (uuid: string, role: "user" | "assistant", text: string) => JSON.stringify(role === "user"
        ? { type: "user", uuid, sessionId: "sess-1", message: { role, content: text } }
        : { type: "assistant", uuid, sessionId: "sess-1", message: { id: `m-${uuid}`, role, stop_reason: "end_turn", content: [{ type: "text", text }] } });
      // The fixture's chat turn, already in the transcript, then a terminal turn.
      writeFileSync(txPath, `${line("u-1", "user", "First chat turn")}\n${line("a-1", "assistant", "Initial reply")}\n`);
      const follower = new ClaudeTranscriptFollower({ store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1" });
      expect(follower.syncBeforeTerminalAttach(true)).toEqual({ ok: true, unsafeDetail: null });
      appendFileSync(txPath, `${line("u-2", "user", "Second turn in terminal")}\n${line("a-2", "assistant", "Reply two")}\n`);
      follower.poll();
      expect(host.getThread("alex", thread.id)!.turns.map(one => one.userPrompt)).toEqual(["First chat turn", "Second turn in terminal"]);
      const inode = statSync(txPath).ino;
      // Compaction rewrites the file at the same path: a new first line, the next turn, at least as many bytes.
      writeFileSync(txPath, `${JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "cmp-1", sessionId: "sess-1" })}\n${line("u-2", "user", "Second turn in terminal")}\n${line("a-2", "assistant", "Reply two")}\n${line("u-3", "user", "After compaction")}\n${line("a-3", "assistant", "Reply three")}\n`);
      expect(statSync(txPath).ino).toBe(inode);
      follower.poll();
      const turns = host.getThread("alex", thread.id)!.turns;
      expect(turns.map(one => one.userPrompt)).toEqual(["First chat turn", "Second turn in terminal", "After compaction"]);
    } finally {
      host.close();
      store.close();
    }
  });

  test("lines read while another process holds the database are read again, once", async () => {
    const { root, stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    const other = new DatabaseSync(join(root, "state.db"));
    try {
      shortWriterWait(store, 1);
      const txPath = join(projectDirFor(configDir, realClone), "sess-1.jsonl");
      const follower = new ClaudeTranscriptFollower({ store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1" });
      writeFileSync(txPath, [
        { type: "user", uuid: "u-1", sessionId: "sess-1", message: { role: "user", content: "Check the footer" } },
        { type: "assistant", uuid: "a-1", sessionId: "sess-1", message: { id: "m-1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "It is fine." }], usage: { input_tokens: 10, output_tokens: 4 } } },
      ].map(one => JSON.stringify(one) + "\n").join(""));
      other.exec("BEGIN IMMEDIATE");
      expect(() => follower.poll()).toThrow(/locked/);
      other.exec("ROLLBACK");
      follower.poll(); follower.poll();
      expect(host.getThread("alex", thread.id)!.turns.slice(1)).toMatchObject([{ userPrompt: "Check the footer", assistantText: "It is fine.", status: "completed", usage: { inputTokens: 10, outputTokens: 4 } }]);
    } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); host.close(); store.close(); }
  });

  test("survives rotation, truncation, compaction, resumed pre-seeding, and Toolroll restart without duplicating messages", async () => {
    const { stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const pDir = projectDirFor(configDir, realClone);
      const txPath = join(pDir, "sess-1.jsonl");
      // Existing transcript lines from the prior `claude -p` turn.
      const priorUser = JSON.stringify({
        type: "user",
        uuid: "prior-u-1",
        sessionId: "sess-1",
        message: { role: "user", content: "First chat turn" },
      });
      const priorAsst = JSON.stringify({
        type: "assistant",
        uuid: "prior-a-1",
        sessionId: "sess-1",
        message: { id: "m-prior", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Initial reply" }] },
      });
      writeFileSync(txPath, `${priorUser}\n${priorAsst}\n`);

      const follower1 = new ClaudeTranscriptFollower({
        store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1",
      });
      // Pre-seed before terminal attach so prior `claude -p` turn is NOT duplicated.
      expect(follower1.syncBeforeTerminalAttach(true)).toEqual({ ok: true, unsafeDetail: null });
      expect(host.getThread("alex", thread.id)!.turns).toHaveLength(1);

      // New terminal turn arrives.
      const termUser = JSON.stringify({
        type: "user",
        uuid: "term-u-2",
        sessionId: "sess-1",
        message: { role: "user", content: "Second turn in terminal" },
      });
      const termAsst = JSON.stringify({
        type: "assistant",
        uuid: "term-a-2",
        sessionId: "sess-1",
        message: { id: "m-2", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Reply two" }] },
      });
      appendFileSync(txPath, `${termUser}\n${termAsst}\n`);
      follower1.poll();
      expect(host.getThread("alex", thread.id)!.turns).toHaveLength(2);

      // Simulate file rotation (new inode with compaction boundary + replayed prior lines + new line 3).
      const rotatedTmp = join(pDir, "sess-1.jsonl.rotated");
      const compactLine = JSON.stringify({ type: "system", subtype: "compact_boundary", uuid: "cmp-1", sessionId: "sess-1" });
      const termUser3 = JSON.stringify({
        type: "user",
        uuid: "term-u-3",
        sessionId: "sess-1",
        message: { role: "user", content: "After compaction" },
      });
      const termAsst3 = JSON.stringify({
        type: "assistant",
        uuid: "term-a-3",
        sessionId: "sess-1",
        message: { id: "m-3", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Reply three" }] },
      });
      writeFileSync(rotatedTmp, `${priorUser}\n${termUser}\n${compactLine}\n${termUser3}\n${termAsst3}\n`);
      rmSync(txPath);
      writeFileSync(txPath, `${priorUser}\n${termUser}\n${compactLine}\n${termUser3}\n${termAsst3}\n`);
      rmSync(rotatedTmp);

      follower1.poll();
      let turns = host.getThread("alex", thread.id)!.turns;
      expect(turns).toHaveLength(3);
      expect(turns.map(t => t.userPrompt)).toEqual(["First chat turn", "Second turn in terminal", "After compaction"]);

      // Simulate truncation (file rewritten shorter with old uuid + brand new uuid 4).
      const termUser4 = JSON.stringify({
        type: "user",
        uuid: "term-u-4",
        sessionId: "sess-1",
        message: { role: "user", content: "After truncation" },
      });
      writeFileSync(txPath, `${termUser3}\n${termUser4}\n`);
      follower1.poll();
      turns = host.getThread("alex", thread.id)!.turns;
      expect(turns).toHaveLength(4);
      expect(turns[3]!.userPrompt).toBe("After truncation");

      // Simulate Toolroll restart: fresh follower reads persisted cursor AND even if sidecar JSON is wiped, DB tx:<uuid> deduplicates!
      const followerRestart = new ClaudeTranscriptFollower({
        store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1",
      });
      expect(followerRestart.hasPersistedState()).toBe(true);
      appendFileSync(txPath, JSON.stringify({
        type: "assistant",
        uuid: "term-a-4",
        sessionId: "sess-1",
        message: { id: "m-4", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "Reply four after restart" }] },
      }) + "\n");
      followerRestart.poll();
      turns = host.getThread("alex", thread.id)!.turns;
      expect(turns).toHaveLength(4);
      expect(turns[3]!.assistantText).toContain("Reply four after restart");
      expect(turns[3]!.status).toBe("completed");

      // Delete persisted cursor file and replay entire transcript from byte 0: SQLite tx:<uuid> must prevent duplicating turn 3 & 4!
      rmSync(transcriptStatePath(stateRoot, thread.id));
      const followerNoCursor = new ClaudeTranscriptFollower({
        store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1",
      });
      followerNoCursor.poll();
      turns = host.getThread("alex", thread.id)!.turns;
      expect(turns).toHaveLength(4);
    } finally {
      host.close();
      store.close();
    }
  });

  test("redacts secrets in transcript lines (user, assistant, and tool inputs)", async () => {
    const { stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const pDir = projectDirFor(configDir, realClone);
      const txPath = join(pDir, "sess-1.jsonl");
      const antKey = "sk-ant-api03-SECRETVALUE1234567890ABCDEF";
      const ghToken = "ghp_1234567890abcdefghijklmnopqrstuvwxyz1234";
      const bearer = "Authorization: Bearer super_secret_jwt_token_value_12345";
      writeFileSync(txPath, [
        JSON.stringify({
          type: "user",
          uuid: "sec-u-1",
          sessionId: "sess-1",
          message: { role: "user", content: `Safe line\n${antKey}\nAnother safe line` },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "sec-a-1",
          sessionId: "sess-1",
          message: {
            id: "sec-m-1",
            role: "assistant",
            stop_reason: "end_turn",
            content: [
              { type: "tool_use", id: "tool-sec", name: "Bash", input: { command: `curl -H "${bearer}" https://example.com` } },
              { type: "text", text: `Checked config.\nFound token ${ghToken}\nDone.` },
            ],
          },
        }),
      ].join("\n") + "\n");

      const follower = new ClaudeTranscriptFollower({
        store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1",
      });
      follower.poll();

      const turn = host.getThread("alex", thread.id)!.turns[1]!;
      expect(turn.userPrompt).not.toContain(antKey);
      expect(turn.userPrompt).toContain("[a line was hidden]");
      expect(turn.userPrompt).toContain("Safe line");
      expect(turn.assistantText).not.toContain(ghToken);
      expect(turn.assistantText).toContain("[a line was hidden]");
      expect(turn.assistantText).toContain("Checked config.");
      expect(turn.tools[0]!.detail).not.toContain("super_secret_jwt_token_value_12345");
    } finally {
      host.close();
      store.close();
    }
  });

  test("refuses symlinked transcript file, symlinked project folder, hardlink, and path traversal session ids", async () => {
    const { root, stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const secretFile = join(root, "top-secret.txt");
      writeFileSync(secretFile, JSON.stringify({
        type: "user",
        uuid: "evil-u-1",
        sessionId: "sess-1",
        message: { role: "user", content: "SECRET_FROM_SYMLINK" },
      }) + "\n");

      // 1. Path traversal session id refused before any filesystem open.
      expect(safeOpenTranscript(configDir, realClone, "../secret")).toMatchObject({ ok: false, reason: "unsafe" });
      expect(safeOpenTranscript(configDir, realClone, "a/b")).toMatchObject({ ok: false, reason: "unsafe" });

      // 2. Symlinked .jsonl file refused via O_NOFOLLOW; zero bytes read.
      const pDir = projectDirFor(configDir, realClone);
      const txPath = join(pDir, "sess-1.jsonl");
      symlinkSync(secretFile, txPath);
      expect(safeOpenTranscript(configDir, realClone, "sess-1")).toMatchObject({ ok: false, reason: "unsafe" });

      const follower = new ClaudeTranscriptFollower({
        store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1",
      });
      const res = follower.poll();
      expect(res.unsafeDetail).toMatch(/symbolic link/i);
      expect(host.getThread("alex", thread.id)!.turns).toHaveLength(1);
      rmSync(txPath);

      // 3. Hardlink to secret file (nlink > 1) refused.
      linkSync(secretFile, txPath);
      expect(safeOpenTranscript(configDir, realClone, "sess-1")).toMatchObject({ ok: false, reason: "unsafe" });
      expect(follower.poll().unsafeDetail).toMatch(/hard link/i);
      rmSync(txPath);

      // 4. Symlinked project slug directory refused.
      const fakeDir = join(root, "elsewhere-dir");
      mkdirSync(fakeDir, { recursive: true });
      writeFileSync(join(fakeDir, "sess-1.jsonl"), JSON.stringify({
        type: "user", uuid: "evil-u-2", message: { role: "user", content: "FROM_SYMLINK_DIR" },
      }) + "\n");
      rmSync(pDir, { recursive: true, force: true });
      symlinkSync(fakeDir, pDir);
      expect(resolveClaudeProjectDir(configDir, realClone, "sess-1")).toMatchObject({ ok: false, reason: "unsafe" });
      expect(follower.poll().unsafeDetail).toMatch(/symlink/i);
      expect(host.getThread("alex", thread.id)!.turns).toHaveLength(1);
    } finally {
      host.close();
      store.close();
    }
  });

  test("Esc in the terminal ends the turn as stopped, and Claude's own note is never shown as the person's message", async () => {
    const { stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const line = (type: string, uuid: string, message: unknown) => JSON.stringify({ type, uuid, sessionId: "sess-1", message });
      writeFileSync(join(projectDirFor(configDir, realClone), "sess-1.jsonl"), [
        line("user", "i-u-1", { role: "user", content: "Make a file" }),
        line("assistant", "i-a-1", { id: "i-m-1", role: "assistant", stop_reason: "tool_use", content: [{ type: "text", text: "Making it" }, { type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "touch a" } }] }),
        line("user", "i-r-1", { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", is_error: true, content: "The user doesn't want to proceed" }] }),
        line("user", "i-u-2", { role: "user", content: [{ type: "text", text: "[Request interrupted by user for tool use]" }] }),
      ].join("\n") + "\n");
      let settled = 0;
      const follower = new ClaudeTranscriptFollower({ store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1", onTurnSettled: () => { settled += 1; } });
      follower.poll();
      const turns = host.getThread("alex", thread.id)!.turns;
      expect(turns).toHaveLength(2);
      expect(turns[1]).toMatchObject({ userPrompt: "Make a file", status: "interrupted", assistantText: "Making it", errorText: "You stopped this answer." });
      expect(follower.isBusy()).toBe(false);
      expect(settled).toBeGreaterThan(0);
    } finally {
      host.close();
      store.close();
    }
  });

  test("tracks AskUserQuestion as terminal-only pending prompt and interrupts active turn cleanly", async () => {
    const { stateRoot, configDir, store, host, thread, realClone } = await makeFixture();
    try {
      const pDir = projectDirFor(configDir, realClone);
      const txPath = join(pDir, "sess-1.jsonl");
      writeFileSync(txPath, [
        JSON.stringify({ type: "user", uuid: "q-u-1", sessionId: "sess-1", message: { role: "user", content: "Deploy?" } }),
        JSON.stringify({
          type: "assistant",
          uuid: "q-a-1",
          sessionId: "sess-1",
          message: {
            id: "q-m-1",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "Starting deploy check..." },
              { type: "tool_use", id: "toolu_ask_1", name: "AskUserQuestion", input: { question: "Which region?" } },
            ],
          },
        }),
      ].join("\n") + "\n");

      const follower = new ClaudeTranscriptFollower({
        store, stateRoot, threadId: thread.id, configDir, realClone, sessionId: "sess-1",
      });
      follower.poll();
      expect(follower.pendingQuestionPrompt()).toEqual({
        kind: "question",
        answerIn: "terminal",
        message: "Answer this in the terminal",
        toolUseId: "toolu_ask_1",
      });

      // Terminal dies mid-answer -> preserves partial text and marks interrupted.
      expect(follower.interruptActiveTurn("The terminal closed before the answer finished.")).toBe(true);
      expect(follower.pendingQuestionPrompt()).toBeNull();
      const turn = host.getThread("alex", thread.id)!.turns[1]!;
      expect(turn.status).toBe("interrupted");
      expect(turn.assistantText).toContain("Starting deploy check...");
      expect(turn.errorText).toContain("terminal closed");
    } finally {
      host.close();
      store.close();
    }
  });
});
