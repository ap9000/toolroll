/**
 * Direct Chat with Codex, end to end: the host starts `toolroll internal chat-turn` (this build's own CLI), which runs a
 * stand-in Codex (test/fixtures/fake-codex-chat.mjs, a node CLI) inside the real OS fence. Proves a node agent starts
 * there (it can look at its own standard streams: they are the turn's pipes, never a file in the denied Direct Chat
 * folder), Codex's own sandbox is off inside Toolroll's, it signs in from the chat's own Codex folder and keeps its
 * session there, the person's own Codex folder and another chat's folder are out of its reach, and a console restart
 * mid-turn leaves its project tools working and everything it held removed when it ends.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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

/** Waits on a fact (a file, a turn's status), failing after its limit. */
async function until<T>(what: string, fact: () => T | null | undefined | false, limitMs = 60_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const got = fact();
    if (got) return got;
    if (Date.now() - started > limitMs) throw new Error(`timed out waiting for ${what}`);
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
    const root = mkTempDir(dirs, "dc-codex-e2e-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db")), stateRoot = join(root, "state");
    mkdirSync(join(root, "agent"));
    const codex = join(root, "agent", "codex");
    writeFileSync(codex, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)} "$@"\n`);
    chmodSync(codex, 0o755);
    // The real fence and turn process; the stand-in can't answer a live plan check.
    return { root, repo, store, stateRoot, host: () => new DirectChatHost(store, { stateRoot, planLogin: null, locateBinary: () => codex }) };
  }
  const settled = async (host: DirectChatHost, threadId: string, limitMs = 60_000): Promise<DirectChatTurnRow> => until("the turn to settle", () => {
    host.reconcileRunningTurns();
    const turn = host.getThread("alex", threadId)?.turns.at(-1);
    return turn !== undefined && turn.status !== "running" ? turn : null;
  }, limitMs);
  const said = (turn: DirectChatTurnRow) => `${turn.status}: ${turn.errorText ?? ""} ${existsSync(turn.stderrPath) ? readFileSync(turn.stderrPath, "utf8").slice(-800) : ""}`;
  const start = (host: DirectChatHost, repo: string, id: string, prompt: string) =>
    host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: id.repeat(32), repo, provider: "codex", modelId: "gpt-6-astra", prompt });

  test("a node agent starts inside the fence; its own Codex folder is its sign-in and session, the person's and another chat's are not", async () => {
    const w = world(), host = w.host();
    try {
      const other = await start(host, w.repo, "1", "Hello");
      if (!other.ok) throw new Error(other.error);
      expect((await settled(host, other.thread.id)).status).toBe("completed");
      const otherSignIn = join(w.stateRoot, "direct-chat", "homes", other.thread.id, "codex", "auth.json");
      expect(readFileSync(otherSignIn, "utf8")).toBe(SIGN_IN);
      const mine = await start(host, w.repo, "2", `Probe. other home: ${otherSignIn}`);
      if (!mine.ok) throw new Error(mine.error);
      const turn = await settled(host, mine.thread.id);
      expect(turn.status, said(turn)).toBe("completed");
      expect(turn.assistantText).toBe("Probed.");
      const probe = JSON.parse(readFileSync(join(mine.thread.clonePath, "probe.json"), "utf8")) as Record<string, unknown>;
      expect(probe).toEqual({ streams: "ok", ownSandboxOff: true, home: join(w.stateRoot, "direct-chat", "homes", mine.thread.id, "codex"), homeSignIn: "yes", homeSession: "yes", personSignIn: "no", otherHome: "no" });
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
    expect(directChatTools(w.store, made.turn.id)).toEqual({ agent: "codex", tools: [{ name: "linear", digest: expect.any(String) }], skipped: [] });
    const next = w.host();
    try {
      writeFileSync(join(made.thread.clonePath, "go"), "");
      const turn = await settled(next, made.thread.id);
      expect(turn.status, said(turn)).toBe("completed");
      expect(turn.assistantText).toBe("Went.");
      // From inside its sandbox, after the restart, the agent reached its broker at the address it was handed (a key
      // it doesn't hold is turned away).
      expect(readFileSync(join(made.thread.clonePath, "broker.status"), "utf8")).toBe("401");
      await until("the turn's folders to go", () => !existsSync(owned.temp) && !existsSync(owned.tools));
      expect(existsSync(join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.owned.json`))).toBe(false);
    } finally { next.close(); w.store.close(); }
  }, 180_000);
});
