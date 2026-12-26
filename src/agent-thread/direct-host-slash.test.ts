import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { importLibrarySkill } from "../skill-library.js";
import { addApprover } from "../scope.js";
import { openStore } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { capabilityDirectory, providerCapabilities } from "./provider-capabilities.js";
import { DirectChatHost } from "./direct-host.js";

describe("DirectChatHost universal slash commands", () => {
  const dirs: string[] = [];
  const tempDir = (p = "dc-slash-") => mkTempDir(dirs, p);
  afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

  function setup(provider: "claude" | "codex" | "gemini" = "claude") {
    const root = tempDir();
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    if (!addApprover(store, "alex", new Date()).ok) throw new Error("fixture");
    const custody = new FakeCustody();
    const spawned: Array<{ args: string[] }> = [];
    let pidSeq = 300;
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-slash",
      locateBinary: () => "/fake/agent",
      spawnTurn: i => {
        spawned.push({ args: i.args });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `start-${pidSeq}`);
        return { pid, pgid: pid, startIdentity: `start-${pidSeq}` };
      },
    });
    return { root, repo, store, custody, spawned, host, provider };
  }

  test("/model, /effort, /compact, and opensInTerminal commands execute without spawning a provider turn", async () => {
    const { repo, store, spawned, host } = setup("claude");
    try {
      const created = await host.createThread({
        owner: "alex",
        localGeneration: 1,
        accountGeneration: 1,
        requestId: "1".repeat(32),
        repo,
        provider: "claude",
        modelId: "opus",
        effort: "high",
        prompt: "Initial message",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      host.stopThread("alex", created.thread.id);
      const initialSpawns = spawned.length;

      // /model show
      const mShow = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "2".repeat(32), prompt: "/model" });
      expect(mShow.ok).toBe(true);
      if (!mShow.ok) return;
      expect(mShow.slashCommand?.command).toBe("model");
      expect(mShow.turn.assistantText).toContain("opus");
      expect(spawned.length).toBe(initialSpawns);

      // /model switch
      const mSwitch = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "3".repeat(32), prompt: "/model sonnet" });
      expect(mSwitch.ok).toBe(true);
      if (!mSwitch.ok) return;
      expect(host.getThread("alex", created.thread.id)?.thread.modelId).toBe("sonnet");
      expect(spawned.length).toBe(initialSpawns);

      // /effort switch + invalid refusal
      const eSwitch = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "4".repeat(32), prompt: "/effort medium" });
      expect(eSwitch.ok).toBe(true);
      if (!eSwitch.ok) return;
      expect(host.getThread("alex", created.thread.id)?.thread.effort).toBe("medium");

      const eBad = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "5".repeat(32), prompt: "/effort cosmic" });
      expect(eBad.ok).toBe(false);
      if (!eBad.ok) expect(eBad.status).toBe(400);

      // /compact clears provider session id and preserves note in feedback
      store.handle.prepare("UPDATE direct_chat_thread SET provider_session_id = ? WHERE id = ?").run("sess-123", created.thread.id);
      const compacted = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "6".repeat(32), prompt: "/compact focus on tests" });
      expect(compacted.ok).toBe(true);
      if (!compacted.ok) return;
      expect(compacted.slashCommand?.command).toBe("compact");
      expect(compacted.turn.assistantText).toContain("focus on tests");
      expect(host.getThread("alex", created.thread.id)?.thread.providerSessionId).toBeNull();
      expect(spawned.length).toBe(initialSpawns);

      // /usage returns opensInTerminal metadata + /term hint without spawning
      const usageCmd = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "7".repeat(32), prompt: "/usage" });
      expect(usageCmd.ok).toBe(true);
      if (!usageCmd.ok) return;
      expect(usageCmd.slashCommand?.opensInTerminal).toBe(true);
      expect(usageCmd.slashCommand?.terminalUrl).toBe("/term");
      expect(usageCmd.turn.assistantText).toContain("/term");
      expect(spawned.length).toBe(initialSpawns);

      // Idempotent retry of the same requestId returns existing turn
      const usageRetry = await host.sendMessage({ owner: "alex", threadId: created.thread.id, requestId: "7".repeat(32), prompt: "/usage" });
      expect(usageRetry.ok).toBe(true);
      if (!usageRetry.ok) return;
      expect(usageRetry.created).toBe(false);
      expect(usageRetry.turn.id).toBe(usageCmd.turn.id);
    } finally {
      host.close();
      store.close();
    }
  });

  test("/<skill> dispatches a provider-neutral skill prompt while preserving original userPrompt", async () => {
    const { repo, store, spawned, host } = setup("codex");
    try {
      const skillBody = "---\nname: audit-auth\ndescription: Audit auth guards\n---\nCheck every route.\n";
      importLibrarySkill(store, { actor: "alex", files: [{ path: "SKILL.md", base64: Buffer.from(skillBody, "utf8").toString("base64") }], source: "local", enable: true });
      expect(host.listRepoSkills(repo).map(s => s.name)).toContain("audit-auth");

      const created = await host.createThread({
        owner: "alex",
        localGeneration: 1,
        accountGeneration: 1,
        requestId: "a".repeat(32),
        repo,
        provider: "codex",
        modelId: "gpt-6-astra",
        prompt: "Start",
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      host.stopThread("alex", created.thread.id);

      const skillTurn = await host.sendMessage({
        owner: "alex",
        threadId: created.thread.id,
        requestId: "b".repeat(32),
        prompt: "/audit-auth check direct-chat routes",
      });
      expect(skillTurn.ok).toBe(true);
      if (!skillTurn.ok) return;
      expect(skillTurn.turn.userPrompt).toBe("/audit-auth check direct-chat routes");
      const lastArgs = spawned.at(-1)?.args.join(" ") ?? "";
      expect(lastArgs).toContain('Invoke skill "audit-auth"');
      expect(lastArgs).toContain("check direct-chat routes");
      host.stopThread("alex", created.thread.id);
    } finally {
      host.close();
      store.close();
    }
  });

  test("a follow-up queued while the agent works still goes out after a local slash command lands mid-turn", async () => {
    const root = tempDir();
    const repo = makeGitRepo(root);
    const store = openStore(join(root, "state.db"));
    if (!addApprover(store, "alex", new Date()).ok) throw new Error("fixture");
    const custody = new FakeCustody();
    let pidSeq = 700;
    const spawned: Array<{ logPath: string; pid: number }> = [];
    const host = new DirectChatHost(store, {
      testOnlyInProcessLaunch: true,
      stateRoot: join(root, "state"),
      custody,
      bootId: () => "boot-slash",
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
    try {
      for (const [n, slash] of ["/usage", "/model sonnet"].entries()) {
        const created = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: String(n + 1).repeat(32), repo, provider: "claude", modelId: "opus", prompt: "First" });
        expect(created.ok).toBe(true);
        if (!created.ok) return;
        const id = created.thread.id;
        const queued = await host.sendMessage({ owner: "alex", threadId: id, requestId: String(n + 3).repeat(32), prompt: "follow up please", queueIfRunning: true });
        expect(queued).toMatchObject({ ok: true, queued: true });
        const receipt = await host.sendMessage({ owner: "alex", threadId: id, requestId: String(n + 5).repeat(32), prompt: slash, queueIfRunning: true });
        expect(receipt.ok).toBe(true);
        const first = spawned.at(-1)!;
        const commands = capabilityDirectory(host.stateRoot, id);
        expect(providerCapabilities(commands, "claude").source).toBe("default");
        const init = JSON.stringify({ type: "system", subtype: "init", slash_commands: ["review"] });
        writeFileSync(first.logPath, init + "\n" + JSON.stringify({ type: "result", subtype: "success", result: "Done" }) + "\n");
        custody.kill(first.pid);
        host.reconcileRunningTurns();
        await host.drainPendingCleanups();
        expect(providerCapabilities(commands, "claude").commands).toMatchObject([{ name: "review" }]);
        const after = host.getThread("alex", id)!;
        expect(after.queuedFollowUp).toBeNull();
        expect(after.turns.map(t => t.userPrompt)).toEqual(["First", slash, "follow up please"]);
        const followUp = spawned.at(-1)!;
        writeFileSync(followUp.logPath, JSON.stringify({ type: "result", subtype: "success", result: "Done" }) + "\n");
        custody.kill(followUp.pid);
        host.reconcileRunningTurns();
        await host.drainPendingCleanups();
      }
    } finally {
      host.close();
      store.close();
    }
  });
});
