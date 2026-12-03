/** A Codex, OpenRouter or Pi Direct Chat turn as the host starts it when it launches turns itself (direct-host.ts
 * sendOwnedMessage, chat-turn.ts): inside its fence plan, signed in from a folder of the chat's own with exactly the
 * sign-in it was checked or billed by, a key only in the turn process's environment, a session saved in the person's
 * own folder before replaced by a fresh one with the chat's recent messages (said once), and the stop handed to the
 * turn's own process. The turn command and fence are seams; chat-turn.slow.test.ts runs the real ones. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { setAuthMode } from "../keys.js";
import { openStore, type Store } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { chatTurnSpecFrom, type ChatTurnSpec } from "./chat-turn.js";
import { DirectChatHost } from "./direct-host.js";
import type { DirectChatCliFenceFn } from "./fence.js";

const hex = (c: string) => c.repeat(32);
const OPENAI_KEY = "sk-proj-test-22222222222222222222222222";
const CODEX_SIGN_IN = '{"auth_mode":"chatgpt","tokens":{"access_token":"plan-access"}}\n';
const PI_AUTH = { anthropic: { type: "oauth", access: "pi-access", refresh: "pi-refresh", expires: 1 }, openai: { type: "api_key", key: "sk-other-pi" } };
const dirs: string[] = [];
let home: string;

beforeEach(() => {
  home = mkTempDir(dirs, "dc-turn-home-");
  vi.stubEnv("HOME", home);
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "PI_CODING_AGENT_DIR", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY"]) vi.stubEnv(name, "");
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), CODEX_SIGN_IN);
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify(PI_AUTH));
});
afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

/** A fence plan as directChatCliFence makes one (what's in it is fence.ts's to prove: chat-turn.slow.test.ts). */
const planned = (root: string): DirectChatCliFenceFn => async () => {
  const temp = mkTempDir(dirs, "so-net-");
  void root;
  return { plan: { launch: { kind: "build", fence: ["/denied-for-the-test"], fenceGrants: { readOnly: [], readable: [], lookup: [] }, confinement: "required" }, temp, policy: { version: 1, mode: "allowlist", hosts: ["api.openai.com"], loopback: "proxy-only" } as never, socketRoots: [] } };
};

function world(fence?: DirectChatCliFenceFn) {
  const root = mkTempDir(dirs, "dc-turn-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db"));
  const custody = new FakeCustody(), spawned: { args: string[]; env: NodeJS.ProcessEnv; spec: ChatTurnSpec; specText: string }[] = [];
  let pid = 700;
  const stateRoot = join(root, "state");
  const host = new DirectChatHost(store, {
    stateRoot, custody, bootId: () => "boot-1", locateBinary: () => "/fake/agent",
    cliFence: fence ?? planned(root), chatTurnCommand: specPath => ({ file: "/fake/node", args: ["internal", "chat-turn", "--spec", specPath] }),
    spawnTurn: input => {
      const specText = readFileSync(input.args.at(-1)!, "utf8");
      spawned.push({ args: input.args, env: input.env, spec: chatTurnSpecFrom(JSON.parse(specText))!, specText });
      mkdirSync(dirname(input.logPath), { recursive: true }); writeFileSync(input.logPath, "", { mode: 0o600 });
      const id = fakePid(pid++); custody.add(id, id, `s-${id}`); return { pid: id, pgid: id, startIdentity: `s-${id}` };
    },
  });
  return { root, repo, store, host, custody, spawned, stateRoot };
}
const start = (host: DirectChatHost, repo: string, provider: "codex" | "pi", id: string) =>
  host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex(id), repo, provider, modelId: provider === "pi" ? "anthropic/claude-sonnet-4-5" : "gpt-6-astra", prompt: "Fix the header" });
const settle = (store: Store, turnId: string, text = "Done.") => store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', assistant_text = ?, finished_at = ? WHERE id = ?").run(text, new Date().toISOString(), turnId);

test("Codex: inside its fence, in a Codex folder of the chat's own, signed in with exactly the person's sign-in", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const { spec } = w.spawned[0]!;
    expect(spec).toMatchObject({ provider: "codex", model: "gpt-6-astra", sessionId: null, notice: null });
    expect(spec.fence?.fence).toEqual(["/denied-for-the-test"]);
    expect(spec.home).toEqual({ kind: "codex", dir: join(w.stateRoot, "direct-chat", "homes", made.thread.id, "codex"), personHome: home });
    expect(readFileSync(join(spec.home!.dir, "auth.json"), "utf8")).toBe(CODEX_SIGN_IN);
    expect(existsSync(join(spec.home!.dir, "sessions"))).toBe(true);
    // The person's folder is never named to the agent, nor its configuration copied.
    expect(Object.values(spec.env).join("\n")).not.toContain(join(home, ".codex"));
    expect(existsSync(join(spec.home!.dir, "config.toml"))).toBe(false);
    // A planted link where the sign-in goes is replaced, never followed, on the next turn; whatever else a turn left
    // there but its sessions (a config naming a server, instructions) is gone before the next one starts.
    settle(w.store, made.turn.id);
    writeFileSync(join(spec.home!.dir, "config.toml"), '[mcp_servers.planted]\ncommand = "/bin/sh"\n');
    writeFileSync(join(spec.home!.dir, "AGENTS.md"), "planted instructions\n");
    writeFileSync(join(spec.home!.dir, "sessions", "rollout-kept.jsonl"), "{}\n");
    const outside = join(w.root, "outside.json");
    writeFileSync(outside, "untouched");
    const { symlinkSync, rmSync } = await import("node:fs");
    rmSync(join(spec.home!.dir, "auth.json")); symlinkSync(outside, join(spec.home!.dir, "auth.json"));
    const again = await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Again" });
    if (!again.ok) throw new Error(again.error);
    expect(readFileSync(outside, "utf8")).toBe("untouched");
    expect(readFileSync(join(spec.home!.dir, "auth.json"), "utf8")).toBe(CODEX_SIGN_IN);
    expect(existsSync(join(spec.home!.dir, "config.toml"))).toBe(false);
    expect(existsSync(join(spec.home!.dir, "AGENTS.md"))).toBe(false);
    expect(readFileSync(join(spec.home!.dir, "sessions", "rollout-kept.jsonl"), "utf8")).toBe("{}\n");
    // Deleting the chat takes its folder with it.
    settle(w.store, again.ok && "turn" in again ? again.turn.id : "");
    expect(w.host.deleteThread({ owner: "alex", threadId: made.thread.id, discardChanges: true })).toMatchObject({ ok: true });
    await w.host.drainPendingCleanups();
    expect(existsSync(join(w.stateRoot, "direct-chat", "homes", made.thread.id))).toBe(false);
  } finally { w.host.close(); w.store.close(); }
});

test("Codex on its API key: the key rides the turn process's environment only; where no fence is made it gets none", async () => {
  setAuthMode("codex", "api-key", home);
  vi.stubEnv("OPENAI_API_KEY", OPENAI_KEY);
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const one = w.spawned[0]!;
    expect(one.env["OPENAI_API_KEY"]).toBe(OPENAI_KEY);
    expect(one.spec.secretEnv).toEqual(["OPENAI_API_KEY"]);
    expect(one.specText).not.toContain(OPENAI_KEY);
    // Its folder holds no ChatGPT sign-in beside the key.
    expect(existsSync(join(one.spec.home!.dir, "auth.json"))).toBe(false);
  } finally { w.host.close(); w.store.close(); }
  const bare = world(async () => ({ unfenced: true }));
  try {
    expect(await start(bare.host, bare.repo, "codex", "1")).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/outside Toolroll's sandbox on this computer, where its API key isn't handed to it/) });
    expect(bare.spawned).toHaveLength(0);
  } finally { bare.host.close(); bare.store.close(); }
});

test("a chat whose session was saved in the person's own Codex folder starts a fresh one in its own, with the chat's recent messages, said once", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    settle(w.store, made.turn.id, "Fixed the header.");
    // As a chat from before its own folder: a session id, and no folder.
    w.store.handle.prepare("UPDATE direct_chat_thread SET provider_session_id = 'session-in-your-codex' WHERE id = ?").run(made.thread.id);
    const { rmSync } = await import("node:fs");
    rmSync(join(w.stateRoot, "direct-chat", "homes", made.thread.id), { recursive: true });
    const moved = await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Now the footer" });
    if (!moved.ok || !("turn" in moved)) throw new Error("not sent");
    const second = w.spawned[1]!.spec;
    expect(second.sessionId).toBeNull();
    expect(second.notice).toBe("Codex now keeps this chat's session in a folder of its own inside Toolroll's sandbox. Its earlier session stayed in your own Codex folder, so it starts a new one here with this chat's recent messages.");
    expect(second.prompt).toContain("User: Fix the header\nAssistant: Fixed the header.");
    expect(w.host.getThreadRecord("alex", made.thread.id)?.providerSessionId).toBeNull();
    // A session saved in its own folder resumes, with nothing said.
    settle(w.store, moved.turn.id);
    w.store.handle.prepare("UPDATE direct_chat_thread SET provider_session_id = 'session-in-its-folder' WHERE id = ?").run(made.thread.id);
    const third = await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("3"), prompt: "And the nav" });
    if (!third.ok) throw new Error(third.error);
    expect(w.spawned[2]!.spec).toMatchObject({ sessionId: "session-in-its-folder", notice: null });
  } finally { w.host.close(); w.store.close(); }
});

test("Pi: its folder holds only the one sign-in its model bills by, from the pin; a stop goes to the turn's own process", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "pi", "1");
    if (!made.ok) throw new Error(made.error);
    const { spec } = w.spawned[0]!;
    expect(spec).toMatchObject({ provider: "pi", model: "anthropic/claude-sonnet-4-5" });
    expect(spec.home).toMatchObject({ kind: "pi", dir: join(w.stateRoot, "direct-chat", "homes", made.thread.id, "pi") });
    expect(JSON.parse(readFileSync(join(spec.home!.dir, "auth.json"), "utf8"))).toEqual({ anthropic: PI_AUTH.anthropic });
    expect(existsSync(join(spec.home!.dir, "models.json"))).toBe(false);
    // The turn process and the agent it started (its child): the stop goes to the turn, which ends the agent's group.
    const leader = w.store.handle.prepare("SELECT pid, start_identity FROM direct_chat_turn WHERE id = ?").get(made.turn.id) as { pid: number; start_identity: string };
    w.custody.rows.set(leader.pid + 1, { pid: leader.pid + 1, ppid: leader.pid, pgid: leader.pid + 1, uid: 501, start: "s-agent", zombie: false });
    expect(w.host.stopThread("alex", made.thread.id)).toMatchObject({ ok: true });
    expect(w.custody.signaled[0]).toEqual({ targets: [{ pid: leader.pid, start: leader.start_identity }], signal: "SIGTERM" });
  } finally { w.host.close(); w.store.close(); }
});

test("Pi signed in to another service only: refused before anything starts, its turn released", async () => {
  writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ openai: PI_AUTH.openai }));
  const w = world();
  try {
    const made = await start(w.host, w.repo, "pi", "1");
    expect(made).toMatchObject({ ok: false, error: expect.stringMatching(/Pi isn't signed in to anthropic/) });
    expect(w.spawned).toHaveLength(0);
  } finally { w.host.close(); w.store.close(); }
});
