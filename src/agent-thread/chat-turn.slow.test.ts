/**
 * Direct Chat with Codex, end to end: the host starts `toolroll internal chat-turn` (this build's own CLI), which runs a
 * stand-in Codex (test/fixtures/fake-codex-chat.mjs, a node CLI) inside the real OS fence. Proves a node agent starts
 * there (it can look at its own standard streams: they are the turn's pipes, never a file in the denied Direct Chat
 * folder), Codex's own sandbox is off inside Toolroll's, it signs in from the chat's own Codex folder and keeps its
 * session there, the person's own Codex folder and another chat's folder are out of its reach, and a console restart
 * mid-turn leaves its project tools working and everything it held removed when it ends.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { NO_OS_FENCE } from "../../test/inside-fence.js";
import { addToolTo } from "../project-tools.js";
import { addApprover } from "../scope.js";
import { directChatTools, openStore, type Store } from "../store.js";
import { cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { DirectChatHost, type DirectChatTurnRow } from "./direct-host.js";

const T0 = new Date();
const FIXTURE = join(import.meta.dirname, "..", "..", "test", "fixtures", "fake-codex-chat.mjs");
const SIGN_IN = '{"auth_mode":"chatgpt","tokens":{"access_token":"person-plan"}}\n';

/** Waits on a fact (a file, a turn's status), failing after its limit with what `seen` says was there instead. */
async function until<T>(what: string, fact: () => T | null | undefined | false, limitMs = 60_000, seen: () => string = () => ""): Promise<T> {
  const started = Date.now();
  for (;;) {
    const got = fact();
    if (got) return got;
    if (Date.now() - started > limitMs) throw new Error(`timed out waiting for ${what} ${seen()}`.trim());
    await new Promise(r => setTimeout(r, 50)); // guard: bound the poll interval of a wait on a fact, which gives up at its limit
  }
}

// Every turn runs its agent inside a new OS sandbox: skipped only where none can be made (inside another sandbox).
describe.skipIf(NO_OS_FENCE)("Direct Chat with Codex, inside the fence", () => {
  const dirs: string[] = [];
  let home: string;
  beforeEach(() => {
    home = mkTempDir(dirs, "dc-codex-home-");
    vi.stubEnv("HOME", home);
    for (const name of ["CODEX_HOME", "OPENAI_API_KEY", "CODEX_API_KEY"]) vi.stubEnv(name, "");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "auth.json"), SIGN_IN);
  });
  afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

  function world(): { root: string; repo: string; store: Store; stateRoot: string; host: () => DirectChatHost } {
    const root = mkTempDir(dirs, "dc-codex-e2e-"), repo = makeGitRepo(root), store = openStore(join(root, "state", "orders.db")), stateRoot = join(root, "state");
    mkdirSync(join(root, "agent"));
    const codex = join(root, "agent", "codex");
    const standIn = join(root, "agent", "chat.mjs");
    copyFileSync(FIXTURE, standIn);
    writeFileSync(codex, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(standIn)} "$@"\n`);
    chmodSync(codex, 0o755);
    // The real fence and turn process; the stand-in can't answer a live plan check.
    return { root, repo, store, stateRoot, host: () => new DirectChatHost(store, { stateRoot, planLogin: null, locateBinary: () => codex }) };
  }
  /** What a chat's turns and their process records say, for a wait that ran out. */
  const turnsSeen = (host: DirectChatHost, store: Store, threadId: string) => JSON.stringify({ session: host.getThreadRecord("alex", threadId)?.providerSessionId ?? null,
    turns: (host.getThread("alex", threadId)?.turns ?? []).map(turn => ({ said: said(turn), pid: turn.pid, stopRequestedAt: turn.stopRequestedAt,
      custody: store.handle.prepare("SELECT agent_pid, agent_pgid, agent_start, settled_at FROM direct_chat_custody WHERE turn_id = ?").get(turn.id) ?? null,
      log: existsSync(turn.logPath) ? readFileSync(turn.logPath, "utf8").slice(-800) : null })) }, null, 1);
  const settled = async (host: DirectChatHost, store: Store, threadId: string): Promise<DirectChatTurnRow> => until("the turn to settle", () => {
    host.reconcileRunningTurns();
    const turn = host.getThread("alex", threadId)?.turns.at(-1);
    return turn !== undefined && !host.getThread("alex", threadId)?.running ? turn : null;
  }, 60_000, () => turnsSeen(host, store, threadId));
  const said = (turn: DirectChatTurnRow) => `${turn.status}: ${turn.errorText ?? ""} ${existsSync(turn.stderrPath) ? readFileSync(turn.stderrPath, "utf8").slice(-800) : ""}`;
  const start = (host: DirectChatHost, repo: string, id: string, prompt: string) =>
    host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: id.repeat(32), repo, provider: "codex", modelId: "gpt-6-astra", prompt });

  test("a node agent starts inside the fence; its own Codex folder is its sign-in and session, the person's and another chat's are not", async () => {
    const w = world(), host = w.host();
    try {
      const other = await start(host, w.repo, "1", "Hello");
      if (!other.ok) throw new Error(other.error);
      expect((await settled(host, w.store, other.thread.id)).status).toBe("completed");
      const otherSignIn = join(w.stateRoot, "direct-chat", "homes", other.thread.id, "codex", "auth.json");
      expect(readFileSync(otherSignIn, "utf8")).toBe(SIGN_IN);
      const mine = await start(host, w.repo, "2", `Probe. other home: ${otherSignIn}`);
      if (!mine.ok) throw new Error(mine.error);
      const turn = await settled(host, w.store, mine.thread.id);
      expect(turn.status, said(turn)).toBe("completed");
      expect(turn.assistantText).toBe("Probed.");
      const probe = JSON.parse(readFileSync(join(mine.thread.clonePath, "probe.json"), "utf8")) as Record<string, unknown>;
      expect(probe).toEqual({ streams: "ok", ownSandboxOff: process.platform !== "win32", home: join(w.stateRoot, "direct-chat", "homes", mine.thread.id, "codex"), homeSignIn: "yes", homeSession: "yes", personSignIn: "no", otherHome: "no" });
      // Its session is kept in its own folder, and the next turn resumes it there.
      expect(host.getThreadRecord("alex", mine.thread.id)?.providerSessionId).toBe("thread-of-the-stand-in");
      expect(readFileSync(join(w.stateRoot, "direct-chat", "homes", mine.thread.id, "codex", "sessions", "rollout.jsonl"), "utf8")).toBe("{}\n");
      // Nothing of the person's Codex folder was written.
      expect(readFileSync(join(home, ".codex", "auth.json"), "utf8")).toBe(SIGN_IN);
      expect(existsSync(join(home, ".codex", "sessions"))).toBe(false);
    } finally { host.close(); w.store.close(); }
  }, 180_000);

  test("the console restarts mid-turn: the turn's project tools keep working, and what it held is removed when it ends", async () => {
    const w = world(), first = w.host();
    expect(addApprover(w.store, "alex", T0)).toMatchObject({ ok: true });
    expect(addToolTo(w.store, w.repo, { name: "linear", transport: "http", command: null, args: [], url: "https://linear.example.test/mcp", secrets: [], bearer: null, headerSecrets: {}, about: "Linear" }, "catalog", "alex", T0)).toMatchObject({ ok: true });
    const made = await start(first, w.repo, "1", "wait for go");
    if (!made.ok) { first.close(); w.store.close(); throw new Error(made.error); }
    await until("the agent to wait", () => existsSync(join(made.thread.clonePath, "waiting")));
    first.close(); await first.drainPendingCleanups();
    const owned = JSON.parse(readFileSync(join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.owned.json`), "utf8")) as { temp: string; tools: string };
    expect(existsSync(owned.temp)).toBe(true);
    expect(existsSync(owned.tools)).toBe(true);
    expect(directChatTools(w.store, made.turn.id)).toEqual({ agent: "codex", tools: [{ name: "linear", digest: expect.any(String) }, { name: "toolroll-secrets", digest: expect.any(String) }], skipped: [] });
    const next = w.host();
    try {
      writeFileSync(join(made.thread.clonePath, "go"), "");
      const turn = await settled(next, w.store, made.thread.id);
      expect(turn.status, said(turn)).toBe("completed");
      expect(turn.assistantText).toBe("Went.");
      // From inside its sandbox, after the restart, the agent reached its broker at the address it was handed (a key
      // it doesn't hold is turned away).
      expect(readFileSync(join(made.thread.clonePath, "broker.status"), "utf8")).toBe("401");
      await until("the turn's folders to go", () => !existsSync(owned.temp) && !existsSync(owned.tools));
      expect(existsSync(join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.owned.json`))).toBe(false);
    } finally { next.close(); w.store.close(); }
  }, 180_000);
  test("a result cannot launch a queued follow-up while the real agent still owns its home", async () => {
    const w = world(), host = w.host();
    try {
      const made = await start(host, w.repo, "1", "result then wait");
      if (!made.ok) throw new Error(made.error);
      await until("the result and live agent", () => existsSync(join(made.thread.clonePath, "waiting")));
      // The agent's marker can land before its wrapper has passed its answer on: wait for the answer itself.
      await until("the answer to be read", () => { host.reconcileRunningTurns(); return host.getThread("alex", made.thread.id)?.turns[0]?.status !== "running"; });
      expect(host.getThread("alex", made.thread.id)).toMatchObject({ running: true, turns: [{ status: "completed" }] });
      expect(await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "2".repeat(32), prompt: "Hello", queueIfRunning: true })).toMatchObject({ ok: true, queued: true });
      host.reconcileRunningTurns();
      expect(host.getThread("alex", made.thread.id)?.turns).toHaveLength(1);
      writeFileSync(join(made.thread.clonePath, "go"), "");
      await until("the queued follow-up to dispatch after settlement", () => { host.reconcileRunningTurns(); return host.getThread("alex", made.thread.id)?.turns.length === 2; });
      expect((await settled(host, w.store, made.thread.id)).status).toBe("completed");
    } finally { host.close(); w.store.close(); }
  }, 180_000);

  test("a killed wrapper leaves its real agent in durable custody until the replacement host kills and verifies it", async () => {
    const w = world(), first = w.host(); let next: DirectChatHost | null = null;
    try {
      const made = await start(first, w.repo, "1", "wait for go");
      if (!made.ok) throw new Error(made.error);
      await until("the real agent to wait", () => {
        const path = join(made.thread.clonePath, "waiting"); return existsSync(path) ? Number(readFileSync(path, "utf8")) : null;
      });
      // The agent's marker can land before its wrapper has passed its session on. A chat with no saved session replays its
      // earlier messages, and the stand-in would then find "wait for go" in the last one: wait for the session itself.
      await until("the chat's session to be saved", () => { first.reconcileRunningTurns(); return first.getThreadRecord("alex", made.thread.id)?.providerSessionId; }, 60_000, () => turnsSeen(first, w.store, made.thread.id));
      const record = w.store.handle.prepare("SELECT agent_pid, agent_pgid, agent_start, settled_at FROM direct_chat_custody WHERE turn_id = ?").get(made.turn.id);
      expect(record).toMatchObject({ agent_pid: expect.any(Number), agent_pgid: record?.["agent_pid"], agent_start: expect.any(String), settled_at: null });
      process.kill(made.turn.pid!, "SIGKILL"); first.close();
      next = w.host();
      expect(await next.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "2".repeat(32), prompt: "Must wait" })).toMatchObject({ ok: false, status: 409 });
      // Its home cannot be pruned or seeded while the orphan is still alive.
      const marker = join(w.stateRoot, "direct-chat", "homes", made.thread.id, "codex", "keep-until-exit"); writeFileSync(marker, "keep");
      expect(existsSync(marker)).toBe(true);
      await settled(next, w.store, made.thread.id);
      expect(w.store.handle.prepare("SELECT settled_at FROM direct_chat_custody WHERE turn_id = ?").get(made.turn.id)?.["settled_at"]).not.toBeNull();
      const sent = await next.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "3".repeat(32), prompt: "Hello" });
      if (!sent.ok) throw new Error(sent.error);
      expect(existsSync(marker)).toBe(false);
      expect((await settled(next, w.store, made.thread.id)).status).toBe("completed");
    } finally { first.close(); next?.close(); w.store.close(); }
  }, 180_000);

});
