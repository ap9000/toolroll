import { APPROVE_AGAIN } from "../launch-access.js";
/** A Codex, OpenRouter or Pi Direct Chat turn as the host starts it when it launches turns itself (direct-host.ts
 * sendOwnedMessage, chat-turn.ts): inside its fence plan, signed in from a folder of the chat's own with exactly the
 * sign-in it was checked or billed by, a key only in the turn process's environment, a session saved in the person's
 * own folder before replaced by a fresh one with the chat's recent messages (said once), and the stop handed to the
 * turn's own process. The turn command and fence are seams; chat-turn.slow.test.ts runs the real ones. */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { setAuthMode } from "../keys.js";
import { openStore, shortWriterWait } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { listArtifactsForThread } from "./artifacts.js";
import { runChatTurn, chatTurnSpecFrom, type ChatTurnSpec } from "./chat-turn.js";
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
  return { plan: { launch: { kind: "build", fence: ["/denied-for-the-test"], fenceGrants: { readOnly: [], readable: [], lookup: [] }, confinement: "required" }, temp, policy: { version: 1, mode: "open", hosts: [], loopback: "any" } as never, socketRoots: [] } };
};

function world(fence?: DirectChatCliFenceFn, launching: () => void = () => {}) {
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
      launching();
      const id = fakePid(pid++); custody.add(id, id, `s-${id}`); return { pid: id, pgid: id, startIdentity: `s-${id}` };
    },
  });
  return { root, repo, store, host, custody, spawned, stateRoot };
}
const start = (host: DirectChatHost, repo: string, provider: "codex" | "pi", id: string) =>
  host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex(id), repo, provider, modelId: provider === "pi" ? "anthropic/claude-sonnet-4-5" : "gpt-6-astra", prompt: "Fix the header" });
const settle = (w: ReturnType<typeof world>, turnId: string, text = "Done.") => {
  w.store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', assistant_text = ?, finished_at = ? WHERE id = ?").run(text, new Date().toISOString(), turnId);
  const pid = w.store.handle.prepare("SELECT pid FROM direct_chat_turn WHERE id = ?").get(turnId)?.["pid"];
  if (typeof pid === "number") w.custody.kill(pid);
  w.host.reconcileRunningTurns();
};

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
    settle(w, made.turn.id);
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
    settle(w, again.ok && "turn" in again ? again.turn.id : "");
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
    expect(await start(bare.host, bare.repo, "codex", "1")).toMatchObject({ ok: false, status: 409, error: expect.stringMatching(/didn’t share the API key or start Codex/) });
    expect(bare.spawned).toHaveLength(0);
  } finally { bare.host.close(); bare.store.close(); }
});

test("a chat whose session was saved in the person's own Codex folder starts a fresh one in its own, with the chat's recent messages, said once", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    settle(w, made.turn.id, "Fixed the header.");
    // As a chat from before its own folder: a session id, and no folder.
    w.store.handle.prepare("UPDATE direct_chat_thread SET provider_session_id = 'session-in-your-codex' WHERE id = ?").run(made.thread.id);
    const { rmSync } = await import("node:fs");
    rmSync(join(w.stateRoot, "direct-chat", "homes", made.thread.id), { recursive: true });
    const moved = await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Now the footer" });
    if (!moved.ok || !("turn" in moved)) throw new Error("not sent");
    const second = w.spawned[1]!.spec;
    expect(second.sessionId).toBeNull();
    expect(second.notice).toBe("Codex now keeps this chat's session in a folder of its own. Its earlier session stayed in your own Codex folder, so it starts a new one here with this chat's recent messages.");
    expect(second.prompt).toContain("User: Fix the header\nAssistant: Fixed the header.");
    expect(w.host.getThreadRecord("alex", made.thread.id)?.providerSessionId).toBeNull();
    // A session saved in its own folder resumes, with nothing said.
    settle(w, moved.turn.id);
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

test.each(["anthropic/claude-sonnet-4-5", "default"])("Pi without a usable model or sign-in (%s): refused without saving a broken chat", async modelId => {
  writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ openai: PI_AUTH.openai }));
  const w = world();
  try {
    const made = await w.host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo: w.repo, provider: "pi", modelId, prompt: "Hello" });
    expect(made).toMatchObject({ ok: false, status: 409 });
    expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_thread").get()).toEqual({ n: 0 });
    expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_turn").get()).toEqual({ n: 0 });
    expect(w.spawned).toHaveLength(0);
  } finally { w.host.close(); w.store.close(); }
});

test("a result keeps admission and queued follow-ups occupied until the wrapper settles", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const marker = join(w.spawned[0]!.spec.home!.dir, "keep-until-exit");
    writeFileSync(marker, "the earlier process still owns this home");
    appendFileSync(made.turn.logPath, JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\n");
    const queued = await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Then check the footer", queueIfRunning: true });
    expect(queued.ok).toBe(true);
    w.host.drainRunningTurnLogs(); w.host.reconcileRunningTurns();
    expect(w.host.getThread("alex", made.thread.id)).toMatchObject({ running: true, turns: [{ status: "completed" }] });
    expect(await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("3"), prompt: "Must wait" })).toMatchObject({ ok: false, status: 409 });
    expect(w.spawned).toHaveLength(1); expect(existsSync(marker)).toBe(true);
    const wrapper = w.custody.rows.get(made.turn.pid!)!;
    w.custody.rows.set(wrapper.pid, { ...wrapper, zombie: true });
    w.host.reconcileRunningTurns(); expect(w.spawned).toHaveLength(1); expect(w.host.getThread("alex", made.thread.id)?.running).toBe(true);
    w.custody.kill(made.turn.pid!); w.host.reconcileRunningTurns(); await w.host.drainPendingCleanups();
    expect(w.spawned).toHaveLength(2);
    expect(w.spawned[1]!.spec.prompt).toContain("Then check the footer");
    expect(existsSync(marker)).toBe(false);
  } finally { w.host.close(); w.store.close(); }
});

test("a replacement host retains custody of the real agent after its wrapper is killed", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const pid = fakePid(999);
    w.custody.add(pid, pid, "s1764028900");
    w.store.handle.prepare("UPDATE direct_chat_custody SET agent_pid = ?, agent_pgid = ?, agent_start = ? WHERE turn_id = ?").run(pid, pid, "s1764028900", made.turn.id);
    w.custody.kill(made.turn.pid!); w.host.close();
    const marker = join(w.spawned[0]!.spec.home!.dir, "keep-until-exit"); writeFileSync(marker, "keep");
    const next = new DirectChatHost(w.store, { stateRoot: w.stateRoot, custody: w.custody, bootId: () => "boot-1", planLogin: null, cliFence: planned(w.root), spawnTurn: () => { throw new Error("must not spawn"); } });
    try {
      expect(await next.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Must wait" })).toMatchObject({ ok: false, status: 409 });
      next.reconcileRunningTurns();
      expect(w.custody.signaled.at(-1)).toEqual({ targets: [{ pid, start: "s1764028900" }], signal: "SIGKILL" });
      expect(existsSync(marker)).toBe(true); expect(next.getThread("alex", made.thread.id)?.running).toBe(true);
      // Only the next verified scan can release the home, after the killed agent is absent.
      next.reconcileRunningTurns(); expect(next.getThread("alex", made.thread.id)?.running).toBe(false);
    } finally { next.close(); }
  } finally { w.store.close(); }
});

test("OpenRouter is refused on an unfenced plan before its key is read, even when unconfined agents are allowed", async () => {
  const w = world(async () => ({ unfenced: true }));
  try {
    w.store.setUnfencedAgentsAllowed(true, "alex", new Date());
    expect(w.store.unfencedAgentsAllowed()).toBe(true);
    const readKey = vi.fn(() => "sk-or-never-read");
    const host = new DirectChatHost(w.store, { stateRoot: w.stateRoot, custody: w.custody, planLogin: null, locateBinary: () => "/fake/codex", cliFence: async () => ({ unfenced: true }), openRouterKey: readKey, spawnTurn: () => { throw new Error("must not spawn"); } });
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo: w.repo, provider: "openrouter", prompt: "Hello" });
      expect(made).toMatchObject({ ok: false, status: 409 }); expect(readKey).not.toHaveBeenCalled();
      expect(w.store.handle.prepare("SELECT 1 FROM direct_chat_turn").get()).toBeUndefined();
    } finally { host.close(); }
  } finally { w.host.close(); w.store.close(); }
});

test("the production turn reports a sandbox cleanup failure and leaves its ownership note for recovery", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const one = w.spawned[0]!, specPath = one.args.at(-1)!;
    // An empty required fence fails before any agent starts, then takes the real turn's cleanup path.
    writeFileSync(specPath, JSON.stringify({ ...one.spec, fence: { ...one.spec.fence, fence: [] } }));
    const lines: Record<string, unknown>[] = [];
    expect(await runChatTurn(specPath, line => lines.push(line), {
      prepareTools: async () => ({ argv: [], env: {}, omitEnv: [], cleanup() { throw Error("the tool server kept listening"); } }),
    })).toBe(1);
    expect(lines.at(-1)).toMatchObject({ kind: "failed", message: "Toolroll couldn't finish closing this turn: the tool server kept listening" });
    expect(existsSync(specPath.replace(/\.chat\.json$/, ".owned.json"))).toBe(true);
  } finally { w.host.close(); w.store.close(); }
});

test("stopping after a result holds the queued follow-up instead of launching it", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    appendFileSync(made.turn.logPath, JSON.stringify({ type: "turn.completed" }) + "\n");
    await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Then check the footer", queueIfRunning: true });
    w.host.drainRunningTurnLogs();
    w.host.stopThread("alex", made.thread.id); w.host.reconcileRunningTurns(); await w.host.drainPendingCleanups();
    expect(w.host.getThread("alex", made.thread.id)).toMatchObject({ running: false, queuedFollowUp: { prompt: "Then check the footer", held: expect.any(String) } });
    expect(w.spawned).toHaveLength(1);
  } finally { w.host.close(); w.store.close(); }
});

test("a reserved wrapper without its identity stays occupied until its startup record arrives", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    w.store.handle.prepare("UPDATE direct_chat_turn SET pid = NULL, start_identity = NULL, pgid = NULL WHERE id = ?").run(made.turn.id);
    w.host.reconcileRunningTurns();
    expect(w.host.getThread("alex", made.thread.id)?.running).toBe(true);
    expect(await w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("2"), prompt: "Must wait" })).toMatchObject({ ok: false, status: 409 });
    expect(w.spawned).toHaveLength(1);
  } finally { w.host.close(); w.store.close(); }
});

test.each(["starts", "can't start"])("a database another process holds as the agent %s: one agent at most, tracked, and the chat says what is true", async how => {
  let hold: (() => void) | null = null;
  const starts = how === "starts", w = world(undefined, () => { hold?.(); if (hold !== null && !starts) throw new Error("no such program"); });
  shortWriterWait(w.store, 1);
  const other = new DatabaseSync(join(w.root, "state.db"));
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    settle(w, made.turn.id);
    hold = () => other.exec("BEGIN IMMEDIATE");
    const send = (id: string, prompt: string) => w.host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex(id), prompt });
    const sent = await send("2", "Check the footer");
    expect(sent).toMatchObject(starts ? { ok: true, created: true, turn: { status: "running" } } : { ok: false, error: "Could not launch codex: no such program" });
    const { spec } = w.spawned.at(-1)!;
    // What the running agent was given stays where it is; what one that never started was given is gone.
    expect(existsSync(spec.temp!)).toBe(starts);
    // Nothing can be saved yet: the chat stays busy, and no second agent starts in it.
    w.host.reconcileRunningTurns();
    expect(w.host.getThread("alex", made.thread.id)?.running).toBe(true);
    expect(await send("3", "And the header")).toMatchObject({ ok: false, status: 409 });
    expect(w.spawned).toHaveLength(2);
    hold = null; other.exec("ROLLBACK");
    w.host.reconcileRunningTurns();
    const turn = () => w.host.getThread("alex", made.thread.id)!.turns.at(-1)!;
    if (starts) {
      expect(turn()).toMatchObject({ status: "running", pid: expect.any(Number), startIdentity: expect.any(String) });
      expect(w.custody.signaled).toEqual([]);
      appendFileSync(turn().logPath, JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\n");
      w.custody.kill(turn().pid!);
      w.host.reconcileRunningTurns();
    }
    expect(turn()).toMatchObject({ status: starts ? "completed" : "failed" });
    expect(w.host.getThread("alex", made.thread.id)?.running).toBe(false);
  } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); w.host.close(); w.store.close(); }
});

// Stop reaches the agent whether or not it can be saved yet, and the chat ends as stopped, never as an answer cut short.
test.each(["running", "whose launch isn't saved", "whose launch is saved with the Stop"])("Stop while another process holds the database, for an agent %s", async which => {
  let hold = which !== "running";
  const w = world(undefined, () => { if (hold) other.exec("BEGIN IMMEDIATE"); });
  const other = new DatabaseSync(join(w.root, "state.db"));
  shortWriterWait(w.store, 1);
  try {
    hold = false;
    const first = await start(w.host, w.repo, "codex", "1");
    if (!first.ok) throw new Error(first.error);
    settle(w, first.turn.id);
    const threadId = first.thread.id, shown = () => w.host.getThread("alex", threadId)!;
    hold = which !== "running";
    expect(await w.host.sendMessage({ owner: "alex", threadId, requestId: hex("2"), prompt: "Check the footer" })).toMatchObject({ ok: true });
    const pid = [...w.custody.rows.keys()].at(-1)!, told = [{ targets: [expect.objectContaining({ pid })], signal: "SIGTERM" }];
    if (which === "whose launch is saved with the Stop") {
      other.exec("ROLLBACK");
      expect(w.host.stopThread("alex", threadId)).toMatchObject({ ok: true });
      expect(w.custody.signaled).toEqual(told);
    } else {
      if (which === "running") other.exec("BEGIN IMMEDIATE");
      expect(w.host.stopThread("alex", threadId)).toEqual({ ok: true, stopped: false, stopping: true });
      expect(w.custody.signaled).toEqual(which === "running" ? told : []);
      if (which === "running") w.custody.kill(pid);
      // Not judged by a record that doesn't say it was stopped.
      w.host.reconcileRunningTurns();
      expect(shown()).toMatchObject({ running: true });
      other.exec("ROLLBACK");
      w.host.reconcileRunningTurns();
      if (which !== "running") expect(w.custody.signaled).toEqual(told);
    }
    w.custody.kill(pid);
    w.host.reconcileRunningTurns();
    expect(shown()).toMatchObject({ running: false });
    expect(shown().turns.at(-1)).toMatchObject({ status: "stopped" });
  } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); w.host.close(); w.store.close(); }
});

test("a last line read before a Stop could be saved doesn't end the chat as if nobody had stopped it", async () => {
  const w = world(), other = new DatabaseSync(join(w.root, "state.db"));
  shortWriterWait(w.store, 1);
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const turn = () => w.host.getThread("alex", made.thread.id)!.turns.at(-1)!;
    other.exec("BEGIN IMMEDIATE");
    expect(w.host.stopThread("alex", made.thread.id)).toEqual({ ok: true, stopped: false, stopping: true });
    appendFileSync(turn().logPath, JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }) + "\n");
    other.exec("ROLLBACK");
    // The quick look at the log comes round before the one that saves the Stop.
    w.host.drainRunningTurnLogs();
    expect(turn()).toMatchObject({ status: "running" });
    w.custody.kill(turn().pid!);
    w.host.reconcileRunningTurns();
    expect(turn()).toMatchObject({ status: "stopped" });
  } finally { if (other.isTransaction) other.exec("ROLLBACK"); other.close(); w.host.close(); w.store.close(); }
});

test("a turn whose settling a busy database cuts short is settled again, and its picture is listed once", async () => {
  const w = world(), prepare = w.store.handle.prepare.bind(w.store.handle);
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    writeFileSync(join(made.thread.clonePath, "chart.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    // The last save of the settle meets a database another process holds, once.
    let met = false;
    vi.spyOn(w.store.handle, "prepare").mockImplementation(((sql: string) => {
      if (!met && sql.startsWith("UPDATE direct_chat_custody SET settled_at")) { met = true; throw Object.assign(new Error("database is locked"), { errcode: 5 }); }
      return prepare(sql);
    }) as typeof prepare);
    expect(() => settle(w, made.turn.id)).toThrow("database is locked");
    expect(w.host.getThread("alex", made.thread.id)).toMatchObject({ running: true });
    w.host.reconcileRunningTurns();
    expect(w.host.getThread("alex", made.thread.id)).toMatchObject({ running: false });
    expect(listArtifactsForThread(w.store, made.thread.id).map(one => one.sourcePath)).toEqual(["chart.png"]);
  } finally { w.host.close(); w.store.close(); }
});

test("a turn reserved but never launched (Toolroll stopped in between) can be stopped, and a late wrapper can't claim it", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    // As if the host died after writing the turn and before its process was recorded.
    w.custody.kill(made.turn.pid!);
    w.store.handle.prepare("UPDATE direct_chat_turn SET pid = NULL, pgid = NULL, start_identity = NULL WHERE id = ?").run(made.turn.id);
    w.host.close();
    const next = new DirectChatHost(w.store, { stateRoot: w.stateRoot, custody: w.custody, bootId: () => "boot-1", stopGraceMs: 0, planLogin: null, cliFence: planned(w.root), spawnTurn: () => { throw new Error("must not spawn"); } });
    try {
      // Unclaimed and not stopped: it stays busy, since a wrapper may still be about to claim it.
      next.reconcileRunningTurns();
      expect(next.getThread("alex", made.thread.id)?.running).toBe(true);
      next.stopThread("alex", made.thread.id);
      next.reconcileRunningTurns();
      expect(next.getThread("alex", made.thread.id)).toMatchObject({ running: false });
      // The claim a chat-turn wrapper makes before starting anything now finds the record closed.
      expect(w.store.handle.prepare("SELECT t.pid FROM direct_chat_turn t JOIN direct_chat_custody c ON c.turn_id = t.id WHERE t.id = ? AND c.settled_at IS NULL").get(made.turn.id)).toBeUndefined();
    } finally { next.close(); }
  } finally { w.store.close(); }
});

test("an agent recorded while recovery reads the process table is judged against a table read after it, never one from before", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const wrapper = made.turn.pid!, agent = fakePid(990);
    // The table is read; meanwhile the wrapper records its agent, starts it and dies. That first read has neither.
    const realTable = w.custody.table.bind(w.custody);
    let raced = false;
    w.custody.table = () => {
      const rows = realTable().filter(r => r.pid !== wrapper);
      if (!raced) {
        raced = true;
        w.custody.add(agent, agent, "s1764028900");
        w.store.handle.prepare("UPDATE direct_chat_custody SET agent_pid = ?, agent_pgid = ?, agent_start = ? WHERE turn_id = ?").run(agent, agent, "s1764028900", made.turn.id);
        w.custody.kill(wrapper);
      }
      return rows;
    };
    w.host.reconcileRunningTurns();
    expect(raced).toBe(true);
    expect(w.host.getThread("alex", made.thread.id)?.running).toBe(true);
    // The live agent is still held: its wrapper is gone, so it is stopped, and only then is the chat free.
    expect(w.custody.signaled.at(-1)).toEqual({ targets: [{ pid: agent, start: "s1764028900" }], signal: "SIGKILL" });
    w.host.reconcileRunningTurns();
    expect(w.host.getThread("alex", made.thread.id)?.running).toBe(false);
  } finally { w.host.close(); w.store.close(); }
});

test("an old Direct Chat handoff stops before tool setup and releases its turn", async () => {
  const w = world();
  try {
    const made = await start(w.host, w.repo, "codex", "1");
    if (!made.ok) throw new Error(made.error);
    const one = w.spawned[0]!, path = one.args.at(-1)!;
    writeFileSync(path, JSON.stringify({ ...one.spec, network: { open: false, hosts: [], loopback: "proxy-only" } }));
    const lines: Record<string, unknown>[] = [];
    let prepared = false;
    expect(await runChatTurn(path, line => lines.push(line), { prepareTools: async () => { prepared = true; return null; } })).toBe(1);
    if (process.platform !== "win32") {
      expect(prepared).toBe(false);
      expect(lines.at(-1)).toEqual({ kind: "failed", message: APPROVE_AGAIN });
    }
    expect(existsSync(path.replace(/\.chat\.json$/, ".owned.json"))).toBe(false);
  } finally { w.host.close(); w.store.close(); }
});
