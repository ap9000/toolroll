/**
 * Tests for item 8: Direct Chat startup timing (TOOLROLL_CHAT_TIMING=1)
 * and safe parallelization of independent startup steps.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { openStore } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { runChatTurn, type ChatTurnSpec } from "./chat-turn.js";
import { DirectChatHost } from "./direct-host.js";

const hex = (c: string) => c.repeat(32);

function makeFakeAgent(dir: string): string {
  const bin = join(dir, "fake-claude");
  const script = join(dir, "fake-claude.mjs");
  writeFileSync(script, `
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", () => {
      process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "ok" }) + "\\n");
    });
    process.stdin.on("end", () => process.exit(0));
  `, { mode: 0o755 });
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

describe("Direct Chat startup timing & parallelization (item 8)", () => {
  const dirs: string[] = [];
  const tempDir = (p = "dc-timing-") => mkTempDir(dirs, p);
  afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

  test("writes debug timing line behind TOOLROLL_CHAT_TIMING=1 without content, and writes nothing when unset", async () => {
    const root = tempDir(), repo = makeGitRepo(root), stateRoot = join(root, "state"), store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let pidSeq = 700;
    const host = new DirectChatHost(store, {
      stateRoot,
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      planLogin: async () => "subscription",
      cliFence: async () => ({ plan: { launch: { kind: "build", fence: [], fenceGrants: { readable: [], readOnly: [], lookup: [] }, confinement: "required" }, temp: mkTempDir(dirs, "so-net-"), policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" } as never, socketRoots: [] } }),
      chatTurnCommand: specPath => ({ file: "/fake/node", args: ["internal", "chat-turn", "--spec", specPath] }),
      spawnTurn: i => {
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(pidSeq++);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      // Unset: no timing.log created.
      vi.stubEnv("TOOLROLL_CHAT_TIMING", "");
      const t1 = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider: "claude", modelId: "opus", prompt: "SECRET_PROMPT_ALPHA" });
      if (!t1.ok) throw new Error(t1.error);
      const timingPath1 = join(dirname(t1.turn.stderrPath), "timing.log");
      expect(existsSync(timingPath1)).toBe(false);

      // Enabled: writes timing line with step ms and zero content/secrets/paths.
      vi.stubEnv("TOOLROLL_CHAT_TIMING", "1");
      const t2 = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("2"), repo, provider: "claude", modelId: "opus", prompt: "SECRET_PROMPT_BETA sk-ant-api03-neverlogthis" });
      if (!t2.ok) throw new Error(t2.error);
      const timingPath2 = join(dirname(t2.turn.stderrPath), "timing.log");
      expect(existsSync(timingPath2)).toBe(true);
      const content = readFileSync(timingPath2, "utf8").trim();
      expect(content).toContain("phase=host");
      expect(content).toContain(`turn=${t2.turn.id}`);
      expect(content).toMatch(/credential_ms=\d+/);
      expect(content).toMatch(/skills_ms=\d+/);
      expect(content).toMatch(/fence_ms=\d+/);
      expect(content).toMatch(/tree_ms=\d+/);
      expect(content).toMatch(/total_ms=\d+/);
      expect(content).not.toContain("SECRET_PROMPT_BETA");
      expect(content).not.toContain("sk-ant-api03");
      expect(content).not.toContain(repo);
      expect(content).not.toContain(t2.thread.clonePath);
    } finally {
      host.close();
      store.close();
    }
  });

  test("sendOwnedMessage runs credential proof and cliFence concurrently and cleans up temp on credential refusal", async () => {
    const root = tempDir("dc-par-host-"), repo = makeGitRepo(root), stateRoot = join(root, "state"), store = openStore(join(root, "state.db"));
    const custody = new FakeCustody();
    let credStarted!: () => void;
    let fenceStarted!: () => void;
    const waitCred = new Promise<void>(r => { credStarted = r; });
    const waitFence = new Promise<void>(r => { fenceStarted = r; });
    let createdTemp = "";
    let refuseCred = false;

    const host = new DirectChatHost(store, {
      stateRoot,
      custody,
      bootId: () => "boot-1",
      locateBinary: () => "/fake/claude",
      planLogin: (async () => {
        credStarted();
        // Only resolves once cliFence has ALSO started (proves real concurrency, deadlocks if sequential).
        await Promise.race([
          waitFence,
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error("credential and fence did not overlap")), 1_000)), // guard: bound deadlock failure if steps run sequentially
        ]);
        return refuseCred ? "unknown" : "subscription";
      }) as never,
      cliFence: async () => {
        fenceStarted();
        await Promise.race([
          waitCred,
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error("fence and credential did not overlap")), 1_000)), // guard: bound deadlock failure if steps run sequentially
        ]);
        createdTemp = mkTempDir(dirs, "so-net-");
        return { plan: { launch: { kind: "build", fence: [], fenceGrants: { readable: [], readOnly: [], lookup: [] }, confinement: "required" }, temp: createdTemp, policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" } as never, socketRoots: [] } };
      },
      chatTurnCommand: specPath => ({ file: "/fake/node", args: ["internal", "chat-turn", "--spec", specPath] }),
      spawnTurn: i => {
        mkdirSync(dirname(i.logPath), { recursive: true });
        writeFileSync(i.logPath, "", { mode: 0o600 });
        const pid = fakePid(720);
        custody.add(pid, pid, `s-${pid}`);
        return { pid, pgid: pid, startIdentity: `s-${pid}` };
      },
    });
    try {
      const ok = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("3"), repo, provider: "claude", modelId: "opus", prompt: "Concurrent launch" });
      expect(ok.ok).toBe(true);

      // Now test refusal cleanup: credential fails while cliFence made a temp folder -> temp MUST be removed.
      refuseCred = true;
      const waitCred2 = new Promise<void>(r => { credStarted = r; });
      const waitFence2 = new Promise<void>(r => { fenceStarted = r; });
      void waitCred2; void waitFence2;
      // Settle turn 1 so we can send turn 2 on the same thread.
      if (!ok.ok) throw new Error(ok.error);
      custody.kill(ok.turn.pid!);
      host.reconcileRunningTurns();
      createdTemp = "";
      const refused = await host.sendMessage({ owner: "alex", threadId: ok.thread.id, requestId: hex("4"), prompt: "Should refuse cleanly" });
      expect(refused.ok).toBe(false);
      expect(createdTemp).not.toBe("");
      expect(existsSync(createdTemp)).toBe(false);
    } finally {
      host.close();
      store.close();
    }
  });

  test("runChatTurn runs proxy and tools setup concurrently, cleans up on refusal, and writes wrapper timing under TOOLROLL_CHAT_TIMING=1", async () => {
    const root = tempDir("dc-par-wrap-"), repo = makeGitRepo(root), stateRoot = join(root, "state"), store = openStore(join(root, "state.db"));
    const binary = makeFakeAgent(root);
    const makeSpec = (turnId: string, threadId: string) => {
      const turnDir = join(stateRoot, "direct-chat", "turns", threadId);
      mkdirSync(turnDir, { recursive: true });
      const specPath = join(turnDir, `${turnId}.chat.json`);
      const ownedPath = join(turnDir, `${turnId}.owned.json`);
      const stamp = new Date("2026-12-20T12:00:00.000Z").toISOString();
      store.handle.prepare(`INSERT OR IGNORE INTO direct_chat_thread (id, owner, local_generation, account_generation, create_request_id, title, repo, clone_path, git_dir, config_sha256, diff_cache_json, is_legacy, branch, base_sha, provider, model_id, effort, provider_session_id, main_dirty_files, archived_at, created_at, updated_at)
        VALUES (?, 'alex', 1, 1, ?, 'Wrap test', ?, ?, NULL, NULL, NULL, 0, 'toolroll/chat-1', '0', 'claude', 'opus', '', NULL, NULL, NULL, ?, ?)`).run(threadId, hex("9"), repo, repo, stamp, stamp);
      store.handle.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, request_id, user_prompt, switched_from_provider, log_path, stderr_path, byte_offset, pid, start_identity, pgid, boot_id, status, stop_requested_at, assistant_text, error_text, created_at, finished_at)
        VALUES (?, ?, (SELECT COALESCE(MAX(seq),0)+1 FROM direct_chat_turn WHERE thread_id=?), ?, 'SECRET_WRAP_PROMPT', NULL, ?, ?, 0, ?, 's-wrap', ?, 'boot-1', 'running', NULL, '', NULL, ?, NULL)`).run(turnId, threadId, threadId, turnId, join(turnDir, `${turnId}.jsonl`), join(turnDir, `${turnId}.stderr`), process.pid, process.pid, stamp);
      store.handle.prepare("INSERT INTO direct_chat_custody (turn_id) VALUES (?)").run(turnId);
      const spec: ChatTurnSpec = {
        version: 1, provider: "claude", binary, model: "opus", effort: null, prompt: "SECRET_WRAP_PROMPT",
        sessionId: null, capMicrousd: null, cwd: repo, env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" }, secretEnv: [],
        fence: { fence: [], fenceGrants: { readable: [], readOnly: [], lookup: [] } },
        network: { open: false, hosts: ["api.anthropic.com"], loopback: "proxy-only" },
        socketRoots: [], temp: null, home: null,
        tools: { turnId, threadId, person: "alex", repo }, untrusted: [repo],
        databaseFile: store.databaseFile()!, stateRoot, owned: { temp: "", skills: null }, notice: null,
      };
      writeFileSync(ownedPath, JSON.stringify(spec.owned), { mode: 0o600 });
      writeFileSync(specPath, JSON.stringify(spec), { mode: 0o600 });
      return { specPath, turnDir };
    };
    try {
      vi.stubEnv("TOOLROLL_CHAT_TIMING", "1");
      // Prove proxy and tools overlap AND proxy.close() runs if tools refuses!
      let proxyStarted!: () => void;
      let toolsStarted!: () => void;
      const waitProxy = new Promise<void>(r => { proxyStarted = r; });
      const waitTools = new Promise<void>(r => { toolsStarted = r; });
      let proxyClosed = false;
      const { specPath, turnDir } = makeSpec(hex("a"), hex("b"));
      const code = await runChatTurn(specPath, () => {}, {
        startProxy: (async () => {
          proxyStarted();
          await Promise.race([
            waitTools,
            new Promise<void>((_, reject) => setTimeout(() => reject(new Error("proxy and tools did not overlap")), 1_000)), // guard: bound deadlock failure if proxy and tools run sequentially
          ]);
          return { port: 19999, secret: "tok", close: async () => { proxyClosed = true; } };
        }) as never,
        prepareTools: async () => {
          toolsStarted();
          await Promise.race([
            waitProxy,
            new Promise<void>((_, reject) => setTimeout(() => reject(new Error("tools and proxy did not overlap")), 1_000)), // guard: bound deadlock failure if tools and proxy run sequentially
          ]);
          return { refused: "Tools refused in test." };
        },
      });
      expect(code).toBe(1);
      expect(proxyClosed).toBe(true);
      const timingFile = join(turnDir, "timing.log");
      expect(existsSync(timingFile)).toBe(true);
      const log = readFileSync(timingFile, "utf8");
      expect(log).toContain("phase=wrapper");
      expect(log).toMatch(/proxy_ms=\d+/);
      expect(log).toMatch(/tools_ms=\d+/);
      expect(log).toMatch(/total_ms=\d+/);
      expect(log).not.toContain("SECRET_WRAP_PROMPT");
      expect(log).not.toContain(repo);
    } finally {
      store.close();
    }
  });
});
