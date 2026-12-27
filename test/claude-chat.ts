import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../src/store.js";
import type { ChatTurnSpec } from "../src/agent-thread/chat-turn.js";

const T0 = new Date("2026-12-20T12:00:00.000Z");
const hex = (c: string) => c.repeat(32);

/** Creates an executable fake `claude` script backed by node for runChatTurn tests. */
export function makeFakeClaude(dir: string, jsBody: string): string {
  const script = join(dir, "fake-claude.mjs");
  const bin = join(dir, "claude");
  writeFileSync(script, jsBody, { mode: 0o755 });
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return bin;
}

export function makeTurnSpec(input: {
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
    ...testChatGuard(input.store, input.repo),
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

export function testChatGuard(store: Store, checkout: string): Pick<ChatTurnSpec, "fence" | "network"> {
  if (process.platform === "win32") return { fence: null, network: null };
  const databaseFile = store.databaseFile()!;
  return {
    fence: { fence: [databaseFile], fenceGrants: { readable: [], readOnly: [], lookup: [], guard: { databaseFile, checkout } } },
    network: { open: true, hosts: [], loopback: "any" },
  };
}
