/**
 * Focused regression tests for Direct Chat live behavior:
 * 1. A person's Stop is never a failure (every provider).
 * 2. A message queued after Stop goes out on settle (pre-stop held, combined order, disk restore held).
 * 4. The agent may commit on its branch; Ship snapshots agent commits + uncommitted edits.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { declareNewInstallSolo } from "../install-mode.js";
import { addApprover } from "../scope.js";
import { openStore } from "../store.js";
import { FakeCustody, GIT_TEST_ENV as GIT_ENV, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import type { CustodyIO, ProcRow } from "./custody.js";
import { DirectChatHost, buildTurnPrompt } from "./direct-host.js";
import type { DirectChatProvider } from "./providers.js";
import { executeDirectChatShip, previewDirectChatShip } from "./ship.js";

const T0 = new Date("2026-12-20T12:00:00.000Z");
const hex = (c: string) => c.repeat(32);
const gitOut = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();

/** A custody mock that keeps processes alive until explicitly killed (so SIGTERM leaves them "stopping"). */
class ManualCustody implements CustodyIO {
  readonly platform: NodeJS.Platform = "darwin";
  readonly self = 1;
  readonly identityBound = true;
  readonly rows = new Map<number, ProcRow>();
  readonly signaled: Array<{ pid: number; sig: NodeJS.Signals }> = [];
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
      else out.set(t.pid, "sent");
    }
    return out;
  }
}

describe("Direct Chat behavior: Stop, post-stop queue, and agent commits", () => {
  const dirs: string[] = [];
  const tempDir = (p = "dc-beh-") => mkTempDir(dirs, p);
  afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

  const providerStopCases: Array<{
    provider: Exclude<DirectChatProvider, "openrouter" | "pi" | "antigravity" | "opencode" | "kilocode" | "kiro" | "cline" | "goose" | "amp" | "qwen" | "auggie" | "copilot" | "mistral-vibe" | "cursor" | "droid">;
    partialLine: string;
    endingLine: string;
    keptText: string;
  }> = [
    {
      provider: "gemini",
      partialLine: JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Halfway through checking routes." } }),
      endingLine: JSON.stringify({ event: "result", result: { status: "ERROR", error: "interrupted", response: "" } }),
      keptText: "Halfway through checking routes.",
    },
    {
      provider: "claude",
      partialLine: JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Checking Claude logs." } } }),
      endingLine: JSON.stringify({ type: "result", is_error: true, result: "Request interrupted by SIGTERM" }),
      keptText: "Checking Claude logs.",
    },
    {
      provider: "codex",
      partialLine: JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "Drafted fix." } }),
      endingLine: JSON.stringify({ type: "turn.failed", error: { message: "interrupted" } }),
      keptText: "Drafted fix.",
    },
  ];

  test.each(providerStopCases)("item 1: a person's Stop settles as stopped with words kept and no error text ($provider)", async ({ provider, partialLine, endingLine, keptText }) => {
    const root = tempDir(), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
    const custody = new ManualCustody();
    let logPath = "";
    let pidSeq = 200;
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: () => `/fake/${provider}`,
      spawnTurn: i => {
        logPath = i.logPath;
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, `${partialLine}\n`, { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider, prompt: "Inspect code" });
      expect(started.ok).toBe(true);
      if (!started.ok) return;

      host.drainRunningTurnLogs();
      expect(host.getThread("alex", started.thread.id)?.turns[0]?.assistantText).toBe(keptText);

      // Person presses Stop while process is still alive (SIGTERM sent, still exiting).
      const stopRes = host.stopThread("alex", started.thread.id);
      expect(stopRes).toEqual({ ok: true, stopped: false, stopping: true });

      // Agent reacts to SIGTERM by writing a failure/interrupted result line before exiting.
      appendFileSync(logPath, `${endingLine}\n`);
      host.drainRunningTurnLogs();
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();

      const turn = host.getThread("alex", started.thread.id)?.turns[0];
      expect(turn?.status).toBe("stopped");
      expect(turn?.assistantText).toBe(keptText);
      expect(turn?.errorText).toBeNull();
    } finally {
      host.close();
      store.close();
    }
  });

  test("item 1: Stop also turns a late completed result into stopped with words kept and no error text", async () => {
    const root = tempDir(), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
    const custody = new ManualCustody();
    let logPath = "";
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      spawnTurn: i => {
        logPath = i.logPath;
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, `${JSON.stringify({ type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", delta: { type: "text_delta", text: "Partial answer." } } })}\n`, { mode: 0o600 });
        const pid = fakePid(210);
        custody.add(pid);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("a"), repo, provider: "claude", prompt: "Inspect" });
      if (!started.ok) throw new Error(started.error);
      host.drainRunningTurnLogs();
      expect(host.stopThread("alex", started.thread.id)).toEqual({ ok: true, stopped: false, stopping: true });
      appendFileSync(logPath, `${JSON.stringify({ type: "result", is_error: false, result: "" })}\n`);
      custody.kill(started.turn.pid!);
      host.reconcileRunningTurns();
      const turn = host.getThread("alex", started.thread.id)?.turns[0];
      expect(turn?.status).toBe("stopped");
      expect(turn?.assistantText).toBe("Partial answer.");
      expect(turn?.errorText).toBeNull();
    } finally {
      host.close();
      store.close();
    }
  });

  test("item 2: messages queued after Stop dispatch on settle, carry pre-stop held messages first, and restored disk queues stay held", async () => {
    const root = tempDir(), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
    const custody = new ManualCustody();
    let nowMs = T0.getTime();
    let pidSeq = 300;
    const spawned: Array<{ logPath: string; pid: number }> = [];
    const makeHost = () => new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      now: () => new Date(nowMs),
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      spawnTurn: i => {
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid);
        spawned.push({ logPath: i.logPath, pid });
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    const host = makeHost();
    try {
      // Case A: message queued AFTER Stop goes out as soon as turn settles (even at the same clock tick).
      const s1 = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider: "claude", prompt: "First" });
      if (!s1.ok) throw new Error(s1.error);
      expect(host.stopThread("alex", s1.thread.id)).toEqual({ ok: true, stopped: false, stopping: true });
      const afterStop = await host.sendMessage({ owner: "alex", threadId: s1.thread.id, requestId: hex("2"), prompt: "Send right after stop", queueIfRunning: true });
      expect(afterStop).toMatchObject({ ok: true, queued: true });
      // Per-part queuedAt recorded.
      const queuedA = host.getThread("alex", s1.thread.id)?.queuedFollowUp;
      expect(queuedA?.parts?.[0]?.queuedAt).toBe(new Date(nowMs).toISOString());

      custody.kill(s1.turn.pid!);
      host.reconcileRunningTurns();
      await host.drainPendingCleanups();

      const afterA = host.getThread("alex", s1.thread.id)!;
      expect(afterA.queuedFollowUp).toBeNull();
      expect(afterA.turns).toHaveLength(2);
      expect(afterA.turns[0]?.status).toBe("stopped");
      expect(afterA.turns[1]?.userPrompt).toBe("Send right after stop");
      expect(afterA.turns[1]?.status).toBe("running");

      // Case B: BOTH a message queued BEFORE Stop AND a message queued AFTER Stop exist -> later carries earlier first.
      nowMs += 1_000;
      const beforeStop = await host.sendMessage({ owner: "alex", threadId: s1.thread.id, requestId: hex("3"), prompt: "Queued before stop", queueIfRunning: true });
      expect(beforeStop).toMatchObject({ ok: true, queued: true });
      nowMs += 1_000;
      expect(host.stopThread("alex", s1.thread.id)).toEqual({ ok: true, stopped: false, stopping: true });
      nowMs += 1_000;
      const afterStop2 = await host.sendMessage({ owner: "alex", threadId: s1.thread.id, requestId: hex("4"), prompt: "Queued after stop", queueIfRunning: true });
      expect(afterStop2).toMatchObject({ ok: true, queued: true });

      custody.kill(afterA.turns[1]!.pid!);
      host.reconcileRunningTurns();
      await host.drainPendingCleanups();

      const afterB = host.getThread("alex", s1.thread.id)!;
      expect(afterB.queuedFollowUp).toBeNull();
      expect(afterB.turns).toHaveLength(3);
      expect(afterB.turns[2]?.userPrompt).toBe("Queued before stop\n\nQueued after stop");

      // Case C: ONLY a message queued BEFORE Stop stays held (STOPPED_QUEUE).
      nowMs += 1_000;
      await host.sendMessage({ owner: "alex", threadId: s1.thread.id, requestId: hex("5"), prompt: "Only before stop", queueIfRunning: true });
      nowMs += 1_000;
      expect(host.stopThread("alex", s1.thread.id)).toEqual({ ok: true, stopped: false, stopping: true });
      custody.kill(afterB.turns[2]!.pid!);
      host.reconcileRunningTurns();
      await host.drainPendingCleanups();

      const afterC = host.getThread("alex", s1.thread.id)!;
      expect(afterC.turns).toHaveLength(3);
      expect(afterC.queuedFollowUp?.held).toContain("You stopped the agent");
      expect(afterC.queuedFollowUp?.prompt).toBe("Only before stop");

      // Case D: Restored queue from disk (even with part.queuedAt > stopRequestedAt) stays held after restart.
      const s2 = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("6"), repo, provider: "claude", prompt: "Fresh" });
      if (!s2.ok) throw new Error(s2.error);
      nowMs += 1_000;
      expect(host.stopThread("alex", s2.thread.id)).toEqual({ ok: true, stopped: false, stopping: true });
      nowMs += 1_000;
      await host.sendMessage({ owner: "alex", threadId: s2.thread.id, requestId: hex("7"), prompt: "Saved on disk after stop", queueIfRunning: true });
      host.close();

      const restarted = makeHost();
      try {
        custody.kill(s2.turn.pid!);
        restarted.reconcileRunningTurns();
        await restarted.drainPendingCleanups();
        const afterRestart = restarted.getThread("alex", s2.thread.id)!;
        expect(afterRestart.turns).toHaveLength(1);
        expect(afterRestart.queuedFollowUp?.held).toBeTruthy();
      } finally {
        restarted.close();
      }
    } finally {
      host.close();
      store.close();
    }
  });

  test("item 4: buildTurnPrompt allows committing on this branch and Ship snapshots agent commits + uncommitted edits", async () => {
    const prompt = buildTurnPrompt({ userPrompt: "Please commit this", branch: "toolroll/chat-12345678", isFirstTurnForProvider: true, priorTurns: [] });
    expect(prompt).toContain("toolroll/chat-12345678");
    expect(prompt).not.toContain("do not run git commit");
    expect(prompt).toMatch(/may commit on this branch/i);
    expect(prompt).toMatch(/never push or open a pull request/i);
    expect(prompt).toMatch(/Ship in Toolroll/i);

    const root = tempDir("dc-commit-ship-"), repo = makeGitRepo(root);
    // Add a second commit in main so HEAD~1 exists to test moving HEAD below baseSha.
    writeFileSync(join(repo, "base2.txt"), "second base commit\n");
    gitOut(repo, "add", "base2.txt");
    gitOut(repo, "-c", "user.email=t@e.com", "-c", "user.name=T", "commit", "-qm", "base2");

    const store = openStore(join(root, "state.db"));
    const op = addApprover(store, "alex", T0);
    if (!op.ok) throw new Error("addApprover");
    declareNewInstallSolo(store, "alex", T0);
    const custody = new FakeCustody();
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      spawnTurn: i => {
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(400);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const started = await host.createThread({ owner: "alex", localGeneration: null, accountGeneration: 1, requestId: hex("8"), repo, provider: "claude", prompt: "Commit a change" });
      if (!started.ok) throw new Error(started.error);
      host.stopThread("alex", started.thread.id);

      // Agent commits one file on the chat branch AND leaves a second uncommitted edit.
      writeFileSync(join(started.thread.clonePath, "committed.ts"), "export const committed = 1;\n");
      gitOut(started.thread.clonePath, "add", "committed.ts");
      gitOut(started.thread.clonePath, "-c", "user.email=agent@example.com", "-c", "user.name=Agent", "commit", "-qm", "Agent commit");
      writeFileSync(join(started.thread.clonePath, "uncommitted.ts"), "export const dirty = 2;\n");

      const preview = previewDirectChatShip(store, { stateRoot: host.stateRoot, owner: "alex", threadId: started.thread.id });
      expect(preview.ok).toBe(true);
      if (!preview.ok) return;
      expect(preview.preview.changedFiles).toEqual(["committed.ts", "uncommitted.ts"]);

      const shipped = executeDirectChatShip(store, { stateRoot: host.stateRoot, owner: "alex", threadId: started.thread.id, mode: "keep-branch", termsDigest: preview.preview.termsDigest });
      expect(shipped.ok).toBe(true);
      if (!shipped.ok) return;
      expect(gitOut(repo, "show", `${shipped.ship.candidateSha}:committed.ts`)).toBe("export const committed = 1;");
      expect(gitOut(repo, "show", `${shipped.ship.candidateSha}:uncommitted.ts`)).toBe("export const dirty = 2;");
      expect(gitOut(repo, "log", "--format=%s", `${started.thread.baseSha}..${shipped.ship.candidateSha}`)).toContain("Agent commit");

      // Moving HEAD off the branch (detached at baseSha with no changes) is refused (no changes to ship).
      gitOut(started.thread.clonePath, "checkout", "--detach", started.thread.baseSha);
      const offBranchNoChanges = previewDirectChatShip(store, { stateRoot: host.stateRoot, owner: "alex", threadId: started.thread.id });
      expect(offBranchNoChanges).toMatchObject({ ok: false, status: 409 });

      // Moving HEAD below baseSha (reset to HEAD~1 of baseSha) still has baseSha diff visibility as today (doesn't corrupt main or base).
      gitOut(started.thread.clonePath, "checkout", started.thread.branch);
      gitOut(started.thread.clonePath, "reset", "--hard", `${started.thread.baseSha}~1`);
      const belowBase = previewDirectChatShip(store, { stateRoot: host.stateRoot, owner: "alex", threadId: started.thread.id });
      // Today inspectCloneForShip compares baseSha..HEAD, showing base2.txt as deleted; main repo HEAD is still untouched.
      expect(belowBase.ok).toBe(true);
      if (belowBase.ok) expect(belowBase.preview.changedFiles).toEqual(["base2.txt"]);
      expect(existsSync(join(repo, "base2.txt"))).toBe(true);
      expect(readFileSync(join(repo, "base2.txt"), "utf8")).toBe("second base commit\n");
    } finally {
      host.close();
      store.close();
    }
  });
});
