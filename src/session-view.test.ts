/**
 * End-to-end integration tests for One Session, Two Views (Requirement 8) using
 * a real `node-pty`, a fake interactive `claude` program, `DirectChatHost`,
 * `TerminalHost`, and `SessionViewCoordinator`.
 *
 * Covers:
 * - Opening existing chat (--resume) and new chat (--session-id) in its own clone (no copy, no new worktree)
 * - Message from chat reaching the terminal once (bracketed paste + Return, tool rows, live diffCache)
 * - Message typed in the terminal appearing in chat once as the person's
 * - Both at the same moment (simultaneous terminal typing + chat message)
 * - Terminal killed mid-answer (partial answer preserved, marked interrupted, driver returns to chat with same session id)
 * - Switching while a `claude -p` turn runs (waits for turn, reports switching state, opens terminal on turn's session id)
 * - Restart recovery (reconcileAfterRestart catches up once, never duplicates)
 * - Removed chat (delete while open refused & closes terminal; out-of-band archive closes terminal)
 * - Permission prompt in terminal (reports "Answer this in the terminal", refuses typing approvals, waits until resolved)
 * - Non-Claude / missing OS fence refusals (never runs unfenced)
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { cleanTempDirs, FakeCustody, makeGitRepo, mkTempDir } from "./agent-thread/_test-kit.js";
import { DirectChatHost } from "./agent-thread/direct-host.js";
import type { DirectChatFenceFn, DirectChatTurnFence } from "./agent-thread/fence.js";
import { loadPtySpawn, TerminalHost } from "./live-terminal.js";
import { isDatabaseBusy, openStore, shortWriterWait } from "./store.js";
import { fakePid } from "../test/fake-pid.js";
import { claudeProjectFolder } from "./agent-fence.js";
import { ANSWER_IN_TERMINAL_WORDS } from "./session-view-pty.js";
import { SessionViewCoordinator } from "./session-view.js";
import { until, writeFakeClaudeBinary } from "./session-view.test-kit.js";

/** The stand-in creates the file before it fills it: wait for the closing brace. */
const written = (path: string): boolean => existsSync(path) && readFileSync(path, "utf8").trimEnd().endsWith("}");

const ptySpawn = loadPtySpawn();

/** Lightweight test fence returning real-shape fence metadata without needing nested sandbox-exec inside unit tests.
 *  (Real macOS Seatbelt confinement on the chat terminal is proven separately in `test/attacks/session-view-security.test.ts`.) */
function makeUnitFence(tempRoot: string): DirectChatFenceFn {
  return async () => {
    const temp = join(tempRoot, "fence-tmp");
    mkdirSync(temp, { recursive: true });
    const fence: DirectChatTurnFence = {
      launch: { kind: "build", confinement: "required", fence: [], fenceGrants: { readOnly: [], readable: [], lookup: [] } },
      env: {},
      temp,
      close: async () => {},
    };
    return fence;
  };
}

const TEST_CREDENTIAL = async () => ({
  ok: true as const,
  credential: { source: "subscription" as const, provider: "claude" as const },
});

const OWNER = { name: "alex", generation: 1, localGeneration: null };

describe.skipIf(ptySpawn === null || process.platform === "win32")("SessionViewCoordinator (One Session, Two Views)", () => {
  const dirs: string[] = [];
  const tempDir = (prefix = "sv-e2e-") => mkTempDir(dirs, prefix);
  afterEach(() => cleanTempDirs(dirs));

  function makeHarness(fakeOpts: Parameters<typeof writeFakeClaudeBinary>[1] = {}, extra?: {
    osFenceAvailable?: () => boolean;
    fenceTurn?: DirectChatFenceFn;
    terminalHost?: TerminalHost | null;
    spawnTurn?: (i: { logPath: string; cwd: string; args: string[] }) => { pid: number; pgid: number; startIdentity: string | null };
  }) {
    const root = realpathSync(tempDir());
    const repo = makeGitRepo(root);
    const stateRoot = join(root, "state");
    const homeDir = join(root, "home");
    const claudeDir = join(homeDir, ".claude");
    const binDir = join(root, "bin");
    mkdirSync(claudeDir, { recursive: true });
    const fake = writeFakeClaudeBinary(binDir, fakeOpts);

    const store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 900;
    const chatSpawns: Array<{ cwd: string; args: string[] }> = [];
    const directHost = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot,
      custody,
      bootId: () => "boot-1",
      locateBinary: () => fake.binPath,
      spawnTurn: i => {
        chatSpawns.push({ cwd: i.cwd, args: i.args });
        if (extra?.spawnTurn) return extra.spawnTurn(i);
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, `${JSON.stringify({ type: "system", subtype: "init", session_id: "sess-chat-1" })}\n${JSON.stringify({ type: "result", subtype: "success", result: "Initial chat reply" })}\n`);
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `start-${pid}`);
        return { pid, pgid: pid, startIdentity: `start-${pid}` };
      },
    });
    const terminalHost = extra && "terminalHost" in extra
      ? extra.terminalHost ?? null
      : new TerminalHost({
          spawn: ptySpawn!, databaseFile: store.databaseFile()!,
          worktreeRoot: join(stateRoot, "live-worktrees"),
          closeGraceMs: 400,
          env: () => ({ PATH: process.env["PATH"] ?? "", HOME: homeDir, CLAUDE_CONFIG_DIR: claudeDir }),
        });

    const coordinator = new SessionViewCoordinator({
      store,
      directHost,
      terminalHost,
      env: () => ({ PATH: process.env["PATH"] ?? "", HOME: homeDir, CLAUDE_CONFIG_DIR: claudeDir }),
      homeDir: () => homeDir,
      locateClaude: () => fake.binPath,
      fenceTurn: extra?.fenceTurn ?? makeUnitFence(root),
      planLogin: null,
      credentialOf: TEST_CREDENTIAL,
      prepareTools: async () => null,
      testOnlyWrapCommand: (binary, args) => ({ file: binary, args, env: {} }),
      osFenceAvailable: extra?.osFenceAvailable ?? (() => true),
      pollIntervalMs: 25,
      returnDelayMs: 25,
    });

    const cleanup = async () => {
      coordinator.close();
      await terminalHost?.stop();
      directHost.close();
      store.close();
    };
    return { root, repo, stateRoot, homeDir, claudeDir, fake, store, custody, chatSpawns, directHost, terminalHost, coordinator, cleanup };
  }

  test("opens existing chat on its own clone with --resume, delivers chat message once with tools & live diff, and accepts terminal message once", async () => {
    const h = makeHarness({
      toolCall: { name: "Write", command: "created feature.txt" },
      editFile: { name: "feature.txt", content: "hello from shared session" },
    });
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Start session",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();
      const thread = h.directHost.getThreadRecord("alex", created.thread.id)!;
      expect(thread.providerSessionId).toBe("sess-chat-1");

      // Before opening: offers both views, driver is chat.
      expect(h.coordinator.describe("alex", thread.id)).toEqual({
        views: ["chat", "terminal"],
        driver: "chat",
        open: false,
        terminalId: null,
        terminalUnavailableReason: null,
      });

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: thread.id, admit: () => null });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      expect(opened.alreadyOpen).toBe(false);
      expect(opened.sessionId).toBe("sess-chat-1");
      expect(opened.state).toMatchObject({ views: ["chat", "terminal"], driver: "terminal", open: true, terminalId: opened.terminalId });

      // Opening a second time returns the SAME terminal (never a second copy).
      const secondOpen = await h.coordinator.openTerminal({ owner: OWNER, threadId: thread.id, admit: () => null });
      expect(secondOpen).toMatchObject({ ok: true, alreadyOpen: true, terminalId: opened.terminalId });
      expect(h.terminalHost!.list("alex")).toHaveLength(1);
      // No new live-worktrees folder was created — terminal runs directly inside the chat's own clone.
      expect(existsSync(join(h.stateRoot, "live-worktrees"))).toBe(false);

      const realClone = realpathSync(thread.clonePath);
      const launchPath = join(realClone, ".fake-claude-launch.json");
      await until(() => written(launchPath), 6_000, "fake claude launch record");
      const launch = JSON.parse(readFileSync(launchPath, "utf8")) as { argv: string[]; cwd: string; isTTY: boolean };
      expect(launch.cwd).toBe(realClone);
      expect(launch.isTTY).toBe(true);
      expect(launch.argv).toContain("--permission-mode");
      expect(launch.argv).toContain("auto");
      expect(launch.argv).toContain("--resume");
      expect(launch.argv).toContain("sess-chat-1");

      // 1. Send a message from Chat while Terminal drives -> must NOT start `claude -p`, must reach terminal ONCE.
      const beforeChatSpawns = h.chatSpawns.length;
      const chatSend = await h.directHost.sendMessage({
        owner: "alex", threadId: thread.id, requestId: "2".repeat(32), prompt: "Add feature file",
      });
      expect(chatSend.ok).toBe(true);
      // Idempotent retry with same requestId does NOT send a second time.
      const chatSendDup = await h.directHost.sendMessage({
        owner: "alex", threadId: thread.id, requestId: "2".repeat(32), prompt: "Add feature file",
      });
      expect(chatSendDup).toMatchObject({ ok: true, created: false });
      expect(h.chatSpawns.length).toBe(beforeChatSpawns);

      await until(() => {
        const d = h.directHost.getThread("alex", thread.id)!;
        return d.turns.length === 2 && d.turns[1]!.status === "completed";
      }, 8_000, "chat message completed via terminal");

      let detail = h.directHost.getThread("alex", thread.id)!;
      expect(detail.turns).toHaveLength(2);
      expect(detail.turns[1]!.userPrompt).toBe("Add feature file");
      expect(detail.turns[1]!.assistantText).toContain("Echo(1): Add feature file");
      expect(detail.turns[1]!.tools).toEqual([expect.objectContaining({ name: "Write", status: "done" })]);
      expect(detail.diff.changedFiles).toContain("feature.txt");

      // 2. Type a message directly in the terminal -> appears in Chat ONCE as the person's message.
      expect(h.terminalHost!.input(opened.terminalId, "Typed directly in terminal\r", "viewer")).toBe(true);
      await until(() => {
        const d = h.directHost.getThread("alex", thread.id)!;
        return d.turns.length === 3 && d.turns[2]!.status === "completed";
      }, 8_000, "terminal-typed message synced into chat");

      detail = h.directHost.getThread("alex", thread.id)!;
      expect(detail.turns).toHaveLength(3);
      expect(detail.turns[2]!.userPrompt).toBe("Typed directly in terminal");
      expect(detail.turns[2]!.assistantText).toContain("Echo(2): Typed directly in terminal");

      // Verify exact prompt count delivered to fake claude = 2 (each message once).
      const prompts = readFileSync(join(realClone, ".fake-claude-prompts.jsonl"), "utf8")
        .trim().split("\n").map(line => (JSON.parse(line) as { prompt: string }).prompt);
      expect(prompts).toEqual(["Add feature file", "Typed directly in terminal"]);

      // Close and remove terminal -> clone MUST stay intact and driver returns to 'chat' with the SAME session id!
      await h.coordinator.closeTerminal("alex", thread.id);
      await until(() => !h.coordinator.isTerminalDriving(thread.id), 5_000, "terminal exit");
      await h.terminalHost!.remove(opened.terminalId);
      expect(existsSync(realClone)).toBe(true);
      expect(existsSync(join(realClone, "feature.txt"))).toBe(true);

      expect(h.coordinator.describe("alex", thread.id)).toEqual({
        views: ["chat", "terminal"],
        driver: "chat",
        open: false,
        terminalId: null,
        terminalUnavailableReason: null,
      });

      // Next message sent in Chat goes back to `claude -p` with the SAME providerSessionId!
      const afterClose = await h.directHost.sendMessage({
        owner: "alex", threadId: thread.id, requestId: "3".repeat(32), prompt: "Back to chat mode",
      });
      expect(afterClose.ok).toBe(true);
      expect(h.chatSpawns.length).toBe(beforeChatSpawns + 1);
      expect(h.chatSpawns.at(-1)!.args).toContain("--resume");
      expect(h.chatSpawns.at(-1)!.args).toContain("sess-chat-1");
    } finally {
      await h.cleanup();
    }
  });

  test("new chat without a providerSessionId opens terminal with --session-id and shares it back to chat", async () => {
    const h = makeHarness();
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Seed thread",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();
      // Clear provider_session_id to simulate a brand-new chat with no prior Claude session id.
      h.store.handle.prepare("UPDATE direct_chat_thread SET provider_session_id = NULL WHERE id = ?").run(created.thread.id);

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;

      const realClone = realpathSync(created.thread.clonePath);
      const launchPath = join(realClone, ".fake-claude-launch.json");
      await until(() => written(launchPath), 6_000, "fake claude launch with --session-id");
      const launch = JSON.parse(readFileSync(launchPath, "utf8")) as { argv: string[]; sessionId: string };
      expect(launch.argv).toContain("--session-id");
      expect(launch.argv).not.toContain("--resume");
      expect(launch.sessionId).toBe(opened.sessionId);

      // Thread record now carries that exact session id so chat resumes it after terminal closes.
      expect(h.directHost.getThreadRecord("alex", created.thread.id)!.providerSessionId).toBe(opened.sessionId);
    } finally {
      await h.cleanup();
    }
  });

  test("handles simultaneous terminal typing and chat send at the same moment without collision or duplication", async () => {
    const h = makeHarness({ replyDelayMs: 60 });
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      if (!opened.ok) throw new Error(opened.error);
      const realClone = realpathSync(created.thread.clonePath);
      await until(() => existsSync(join(realClone, ".fake-claude-launch.json")), 6_000, "launch");
      // Wait for initial prompt to draw.
      await until(() => (h.terminalHost!.screenText(opened.terminalId) ?? "").includes("❯"), 6_000, "initial prompt");

      // Fire BOTH at the exact same moment: human submits in terminal AND Chat sends a message.
      const [chatRes] = await Promise.all([
        h.directHost.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "4".repeat(32), prompt: "Message from chat" }),
        Promise.resolve(h.terminalHost!.input(opened.terminalId, "Message from terminal\r", "viewer")),
      ]);
      expect(chatRes.ok).toBe(true);

      await until(() => {
        const d = h.directHost.getThread("alex", created.thread.id)!;
        return d.turns.length === 3 && d.turns.every(t => t.status === "completed");
      }, 10_000, "both simultaneous turns completed");

      const turns = h.directHost.getThread("alex", created.thread.id)!.turns.slice(1);
      const userPrompts = turns.map(t => t.userPrompt).sort();
      expect(userPrompts).toEqual(["Message from chat", "Message from terminal"]);
      for (const t of turns) {
        expect(t.assistantText).toContain(t.userPrompt);
      }

      // Neither message got mashed onto the other's line.
      const logged = readFileSync(join(realClone, ".fake-claude-prompts.jsonl"), "utf8")
        .trim().split("\n").map(line => (JSON.parse(line) as { prompt: string }).prompt).sort();
      expect(logged).toEqual(["Message from chat", "Message from terminal"]);
    } finally {
      await h.cleanup();
    }
  });

  test("terminal killed mid-answer preserves partial text, marks turn interrupted, and returns chat to claude -p", async () => {
    const h = makeHarness({ mode: "slow-answer" });
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      if (!opened.ok) throw new Error(opened.error);

      const sent = await h.directHost.sendMessage({
        owner: "alex", threadId: created.thread.id, requestId: "5".repeat(32), prompt: "Long answer please",
      });
      expect(sent.ok).toBe(true);

      // Wait until partial assistant text is streamed into SQLite.
      await until(() => {
        const d = h.directHost.getThread("alex", created.thread.id)!;
        return d.turns.length === 2 && d.turns[1]!.assistantText.includes("Partial reply for: Long answer please");
      }, 8_000, "partial answer streamed");

      // Kill the terminal mid-answer!
      await h.terminalHost!.close(opened.terminalId, "owner");
      await until(() => !h.coordinator.isTerminalDriving(created.thread.id), 5_000, "terminal exited");

      const detail = h.directHost.getThread("alex", created.thread.id)!;
      expect(detail.turns).toHaveLength(2);
      expect(detail.turns[1]!.status).toBe("interrupted");
      expect(detail.turns[1]!.assistantText).toContain("Partial reply for: Long answer please");
      expect(detail.turns[1]!.errorText).toContain("terminal closed");
      expect(h.coordinator.describe("alex", created.thread.id)!.driver).toBe("chat");
    } finally {
      await h.cleanup();
    }
  });

  test("switching while a claude -p turn runs waits for that turn, reports switching state, and opens on its session id", async () => {
    const h = makeHarness();
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Slow chat turn",
      });
      if (!created.ok) throw new Error(created.error);
      // Do NOT settle the first fake process yet -> `claude -p` turn is actively running!
      expect(h.directHost.isTurnRunning(created.thread.id)).toBe(true);

      // Immediate non-waiting probe returns 409 waiting=true with plain words.
      const noWait = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null, waitForTurn: false });
      expect(noWait).toMatchObject({ ok: false, status: 409, waiting: true });
      if (!noWait.ok) expect(noWait.error).toMatch(/waiting for the current reply/i);

      // Start waiting open in parallel.
      const opening = h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null, waitForTurn: true });
      await until(() => h.coordinator.describe("alex", created.thread.id)?.switchingToTerminal === true, 3_000, "switching state visible");

      const whileWaiting = h.coordinator.describe("alex", created.thread.id)!;
      expect(whileWaiting.switchingToTerminal).toBe(true);
      expect(whileWaiting.switchingReason).toMatch(/waiting for the current reply/i);
      // New `claude -p` sends are refused while switching.
      const blockedSend = await h.directHost.sendMessage({
        owner: "alex", threadId: created.thread.id, requestId: "6".repeat(32), prompt: "Should wait",
      });
      expect(blockedSend).toMatchObject({ ok: false, status: 409 });

      // Finish the running `claude -p` turn -> waiting open proceeds automatically!
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await opening;
      expect(opened.ok).toBe(true);
      if (!opened.ok) return;
      expect(opened.waited).toBe(true);
      expect(opened.sessionId).toBe("sess-chat-1");
      expect(h.coordinator.describe("alex", created.thread.id)!.driver).toBe("terminal");
    } finally {
      await h.cleanup();
    }
  });

  test("permission prompt surfaces 'Answer this in the terminal', never types an approval, and waits for human resolution", async () => {
    const h = makeHarness({ mode: "permission" });
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      if (!opened.ok) throw new Error(opened.error);

      await until(() => h.coordinator.describe("alex", created.thread.id)?.pendingPrompt?.kind === "permission", 6_000, "permission prompt detected");
      expect(h.coordinator.describe("alex", created.thread.id)!.pendingPrompt).toEqual({
        kind: "permission",
        answerIn: "terminal",
        message: ANSWER_IN_TERMINAL_WORDS,
      });

      // Explicit chat-side answer attempt is refused and writes ZERO bytes to PTY.
      expect(h.coordinator.answerPrompt("alex", created.thread.id)).toEqual({
        ok: false,
        status: 409,
        error: ANSWER_IN_TERMINAL_WORDS,
      });

      // Send a chat message while permission dialog is up -> must WAIT and NEVER write into permission prompt!
      const sent = await h.directHost.sendMessage({
        owner: "alex", threadId: created.thread.id, requestId: "7".repeat(32), prompt: "After permission",
      });
      expect(sent.ok).toBe(true);
      const realClone = realpathSync(created.thread.clonePath);
      const rawLog = join(realClone, ".fake-claude-raw-stdin.log");
      // Trigger extra polls; fake claude must still have received ZERO stdin bytes while inPermission=true.
      h.coordinator.pollThread(created.thread.id);
      expect(existsSync(rawLog)).toBe(false);

      // Human answers '1' in the terminal -> permission clears, queued chat message injects & completes!
      expect(h.terminalHost!.input(opened.terminalId, "1", "viewer")).toBe(true);
      await until(() => {
        const d = h.directHost.getThread("alex", created.thread.id)!;
        return d.turns.length === 2 && d.turns[1]!.status === "completed";
      }, 8_000, "queued message completed after human approved in terminal");

      expect(h.coordinator.describe("alex", created.thread.id)!.pendingPrompt).toBeUndefined();
      // Verify the ONLY byte received while inPermission=true was the human's "1".
      const rawEntries = readFileSync(rawLog, "utf8").trim().split("\n").map(l => JSON.parse(l) as { data: string; inPermission: boolean });
      expect(rawEntries.filter(e => e.inPermission)).toEqual([{ data: "1", inPermission: true }]);
    } finally {
      await h.cleanup();
    }
  });

  test("reconcileAfterRestart catches up lines written before restart once and settles orphaned running turns", async () => {
    const h = makeHarness();
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      if (!opened.ok) throw new Error(opened.error);

      const sent = await h.directHost.sendMessage({
        owner: "alex", threadId: created.thread.id, requestId: "8".repeat(32), prompt: "Before restart",
      });
      expect(sent.ok).toBe(true);
      await until(() => h.directHost.getThread("alex", created.thread.id)!.turns.length === 2 && h.directHost.getThread("alex", created.thread.id)!.turns[1]!.status === "completed", 8_000, "pre-restart turn");

      // Shut down coordinator & terminal cleanly (simulating Toolroll restart), then append one more turn written right as Toolroll died.
      const realClone = realpathSync(created.thread.clonePath);
      await h.coordinator.closeTerminal("alex", created.thread.id);
      await until(() => !h.coordinator.isTerminalDriving(created.thread.id), 5_000, "terminal closed");
      h.coordinator.close();

      const slug = claudeProjectFolder("/", realClone).path.split("/").pop()!;
      const txPath = join(h.claudeDir, "projects", slug, "sess-chat-1.jsonl");
      appendFileSync(txPath, [
        JSON.stringify({ type: "user", uuid: "post-crash-u", sessionId: "sess-chat-1", message: { role: "user", content: "Written during shutdown" } }),
        JSON.stringify({ type: "assistant", uuid: "post-crash-a", sessionId: "sess-chat-1", message: { id: "pc-m", role: "assistant", stop_reason: null, content: [{ type: "text", text: "Halfway reply" }] } }),
      ].join("\n") + "\n");

      // Brand-new coordinator after restart reconciles once, ingests the missed turn, interrupts it cleanly, and never duplicates.
      const restarted = new SessionViewCoordinator({
        store: h.store,
        directHost: h.directHost,
        terminalHost: h.terminalHost,
        env: () => ({ PATH: process.env["PATH"] ?? "", HOME: h.homeDir, CLAUDE_CONFIG_DIR: h.claudeDir }),
        homeDir: () => h.homeDir,
        locateClaude: () => h.fake.binPath,
        fenceTurn: makeUnitFence(h.root),
        planLogin: null,
        credentialOf: TEST_CREDENTIAL,
        prepareTools: async () => null,
        testOnlyWrapCommand: (binary, args) => ({ file: binary, args, env: {} }),
        osFenceAvailable: () => true,
      });
      try {
        const rec1 = restarted.reconcileAfterRestart();
        expect(rec1.checked).toBe(1);
        expect(rec1.ingestedTurns).toBeGreaterThanOrEqual(1);
        const rec2 = restarted.reconcileAfterRestart();
        expect(rec2.ingestedTurns).toBe(0);

        const turns = h.directHost.getThread("alex", created.thread.id)!.turns;
        expect(turns).toHaveLength(3);
        expect(turns[2]!.userPrompt).toBe("Written during shutdown");
        expect(turns[2]!.assistantText).toContain("Halfway reply");
        expect(turns[2]!.status).toBe("interrupted");
      } finally {
        restarted.close();
      }
    } finally {
      await h.cleanup();
    }
  });

  test("removed chat closes its open terminal and refuses further views", async () => {
    const h = makeHarness();
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      if (!opened.ok) throw new Error(opened.error);

      // Deleting via DirectChatHost while terminal is open returns 409 turn_stopping and triggers terminal close.
      const del1 = h.directHost.deleteThread({ owner: "alex", threadId: created.thread.id, discardChanges: true });
      expect(del1).toMatchObject({ ok: false, status: 409, code: "turn_stopping" });
      await until(() => !h.coordinator.isTerminalDriving(created.thread.id), 5_000, "terminal closed on delete");

      // Once terminal exits, delete succeeds and describe returns null.
      expect(h.directHost.deleteThread({ owner: "alex", threadId: created.thread.id, discardChanges: true })).toMatchObject({ ok: true });
      expect(h.coordinator.describe("alex", created.thread.id)).toBeNull();
      expect(await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null }))
        .toMatchObject({ ok: false, status: 404 });
    } finally {
      await h.cleanup();
    }
  });

  test("refuses unfenced or non-Claude chats with plain-English unavailable reason", async () => {
    const h = makeHarness({}, { osFenceAvailable: () => false });
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const desc = h.coordinator.describe("alex", created.thread.id)!;
      expect(desc.views).toEqual(["chat"]);
      expect(desc.terminalUnavailableReason).toMatch(/confine/i);
      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      expect(opened).toMatchObject({ ok: false, status: 409 });

      // Codex chat reports plain-English reason (plan only, not built yet).
      h.store.handle.prepare("UPDATE direct_chat_thread SET provider = 'codex' WHERE id = ?").run(created.thread.id);
      const codexDesc = h.coordinator.describe("alex", created.thread.id)!;
      expect(codexDesc.views).toEqual(["chat"]);
      expect(codexDesc.terminalUnavailableReason).toMatch(/Codex/i);
    } finally {
      await h.cleanup();
    }
  });

  test("cancelSwitch and AbortSignal cancel a waiting terminal switch without spawning a terminal", async () => {
    const h = makeHarness();
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Long turn",
      });
      if (!created.ok) throw new Error(created.error);
      // Turn is still running (fakePid(900) alive).
      const pendingOpen = h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null, waitForTurn: true });
      await until(() => h.coordinator.describe("alex", created.thread.id)?.switchingToTerminal === true, 3_000, "waiting for turn");

      // Another owner cannot cancel Alex's switch.
      expect(h.coordinator.cancelSwitch("sam", created.thread.id)).toMatchObject({ ok: false, status: 404 });
      expect(h.coordinator.describe("alex", created.thread.id)?.switchingToTerminal).toBe(true);

      // Owner cancels the switch -> waiting openTerminal resolves 409 and spawns nothing.
      expect(h.coordinator.cancelSwitch("alex", created.thread.id)).toEqual({ ok: true, cancelled: true });
      const res = await pendingOpen;
      expect(res).toMatchObject({ ok: false, status: 409, error: "Opening the terminal was cancelled." });
      expect(h.coordinator.isTerminalDriving(created.thread.id)).toBe(false);
      expect(h.coordinator.describe("alex", created.thread.id)?.switchingToTerminal).toBeUndefined();

      // AbortSignal also cancels a waiting openTerminal cleanly.
      const abort = new AbortController();
      const pendingAborted = h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null, waitForTurn: true, signal: abort.signal });
      await until(() => h.coordinator.describe("alex", created.thread.id)?.switchingToTerminal === true, 3_000, "waiting before abort");
      abort.abort();
      const abortedRes = await pendingAborted;
      expect(abortedRes).toMatchObject({ ok: false, status: 409, error: "Opening the terminal was cancelled." });
      expect(h.coordinator.isTerminalDriving(created.thread.id)).toBe(false);
      expect(h.coordinator.describe("alex", created.thread.id)?.switchingToTerminal).toBeUndefined();
    } finally {
      await h.cleanup();
    }
  });

  test("queued message while terminal is blocked exposes queuedFollowUp through DirectChatHost until injected", async () => {
    const h = makeHarness({ mode: "permission" });
    try {
      const created = await h.directHost.createThread({
        owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32),
        repo: h.repo, provider: "claude", modelId: "claude-sonnet-4-6", prompt: "Init",
      });
      if (!created.ok) throw new Error(created.error);
      h.custody.kill(fakePid(900));
      h.directHost.reconcileRunningTurns();

      const opened = await h.coordinator.openTerminal({ owner: OWNER, threadId: created.thread.id, admit: () => null });
      if (!opened.ok) throw new Error(opened.error);
      await until(() => h.coordinator.describe("alex", created.thread.id)?.pendingPrompt?.kind === "permission", 5_000, "permission prompt detected");

      // Send from Chat with queueIfRunning while terminal is blocked on a permission prompt.
      const sent = await h.directHost.sendMessage({
        owner: "alex", threadId: created.thread.id, requestId: "2".repeat(32),
        prompt: "Check edge cases next", queueIfRunning: true,
      });
      expect(sent).toMatchObject({ ok: true, queued: true, queuedFollowUp: { requestId: "2".repeat(32), prompt: "Check edge cases next" } });

      // DirectChatHost.getThread & queuedFollowUpShown expose the queued follow-up immediately.
      const detail = h.directHost.getThread("alex", created.thread.id)!;
      expect(detail.queuedFollowUp).toMatchObject({ requestId: "2".repeat(32), prompt: "Check edge cases next", held: null });

      // Another process holds the database as its turn comes: nothing is typed, and the console carries on (a throw from
      // the poll's timer would end it, and fails this run).
      shortWriterWait(h.store, 1);
      const other = new DatabaseSync(h.store.databaseFile()!), save = h.store.transact.bind(h.store);
      let refused = 0;
      h.store.transact = body => { try { return save(body); } catch (error) { if (isDatabaseBusy(error)) refused++; throw error; } };
      other.exec("BEGIN IMMEDIATE");
      try {
        h.terminalHost!.input(opened.terminalId, "1");
        await until(() => refused > 1, 5_000, "the poll refused twice");
        expect(h.directHost.getThread("alex", created.thread.id)!.queuedFollowUp).toMatchObject({ prompt: "Check edge cases next" });
      } finally { other.exec("ROLLBACK"); other.close(); }
      // Answering the permission prompt in the terminal lets the queued follow-up inject and clears queuedFollowUp.
      await until(() => h.directHost.getThread("alex", created.thread.id)!.queuedFollowUp === null, 5_000, "queued follow-up injected");
      await until(() => h.directHost.getThread("alex", created.thread.id)!.turns.some(t => t.userPrompt === "Check edge cases next"), 5_000, "injected turn recorded");
    } finally {
      await h.cleanup();
    }
  });
});
