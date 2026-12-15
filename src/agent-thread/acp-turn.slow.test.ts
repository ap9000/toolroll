/**
 * Direct Chat with an ACP agent, end to end: the host starts `toolroll internal acp-turn` (this build's own CLI), which
 * runs a stand-in agent (test/fixtures/fake-acp-agent.mjs, admitted by a check of its exact files) inside the real OS
 * fence. Proves the answer and its steps reach the chat, a permission is allowed once inside the fence and a malformed
 * one refused, each turn is a fresh session, a stop cancels the turn and ends what the agent started, a host restart
 * mid-turn doesn't touch the turn, and from inside the sandbox the agent can't reach outside its chat.
 */
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { launchOf } from "../acp-attest.js";
import { confined } from "../exec.js";
import { NO_OS_FENCE } from "../../test/inside-fence.js";
import { addToolTo, deliverTools } from "../project-tools.js";
import { register } from "../runner.js";
import { addApprover } from "../scope.js";
import { directChatTools, openStore, type Store } from "../store.js";
import { cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { DirectChatHost, type DirectChatTurnRow } from "./direct-host.js";
import { runAcpTurn } from "./acp-turn.js";
import { directChatAcpFence, withChatTools } from "./fence.js";

const T0 = new Date();
const FIXTURE = join(import.meta.dirname, "..", "..", "test", "fixtures", "fake-acp-agent.mjs");

/** `script` in /bin/sh through the spawn road an ACP turn's agent takes (exec.ts confined): the same sandbox, the same grants. */
function inTurnSandbox(script: string, fence: readonly string[], grants: import("../agent-fence.js").FenceGrants, cwd: string, temp: string): string[] {
  const launch = confined("/bin/sh", ["-c", script], { fence, fenceGrants: grants, confinement: "required", cwd, temp });
  const ran = spawnSync(launch.file, launch.args, { cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: undefined, TMPDIR: temp, ...launch.env }, timeout: 60_000 });
  if (ran.status === null) throw new Error(`the sandboxed script didn't finish: ${ran.stderr}`);
  return ran.stdout.trim().split("\n").filter(one => one !== "");
}

/** The same, without blocking this process: a local service of the test's (the broker, another port) keeps answering. */
async function inTurnSandboxAsync(script: string, fence: readonly string[], grants: import("../agent-fence.js").FenceGrants, cwd: string, temp: string): Promise<string[]> {
  const launch = confined("/bin/sh", ["-c", script], { fence, fenceGrants: grants, confinement: "required", cwd, temp });
  const child = spawn(launch.file, launch.args, { cwd, env: { ...process.env, NODE_OPTIONS: undefined, TMPDIR: temp, ...launch.env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk.toString("utf8"); });
  await new Promise<void>(done => child.on("close", () => done()));
  return out.trim().split("\n").filter(one => one !== "");
}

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
describe.skipIf(NO_OS_FENCE)("Direct Chat with an ACP agent, inside the fence", () => {
  const dirs: string[] = [];
  afterEach(() => cleanTempDirs(dirs));

  function world(): { root: string; repo: string; store: Store; stateRoot: string; host: () => DirectChatHost } {
    const root = mkTempDir(dirs, "dc-acp-e2e-"), repo = makeGitRepo(root), store = openStore(join(root, "state.db")), stateRoot = join(root, "state");
    register(store, { name: "laptop", host: hostname(), capacity: 1, repos: [repo], now: T0, newToken: () => "tok-laptop" });
    mkdirSync(join(root, "agent"));
    const agent = join(root, "agent", "fake-acp");
    copyFileSync(FIXTURE, agent); chmodSync(agent, 0o755);
    const launch = launchOf(realpathSync(agent), process.env["PATH"] ?? "");
    if ("problem" in launch) throw new Error(launch.problem);
    store.recordAcpAttestation({ provider: "opencode", runner: "laptop", launch, agent: { name: "FakeCode", version: "1.0.0" }, cliVersion: "1.0.0", models: ["fake/model"], checks: ["test"], recordedBy: "test" }, T0);
    return { root, repo, store, stateRoot, host: () => new DirectChatHost(store, { stateRoot }) };
  }
  /** The turn once it settled, read through the host as the page does. */
  const settled = async (host: DirectChatHost, threadId: string, limitMs = 60_000): Promise<DirectChatTurnRow> => until("the turn to settle", () => {
    host.reconcileRunningTurns();
    // Settled is the process gone, not just its reply written: the chat is free only then.
    const thread = host.getThread("alex", threadId), turn = thread?.turns.at(-1);
    return turn !== undefined && turn.status !== "running" && thread?.running === false ? turn : null;
  }, limitMs);
  const said = (turn: DirectChatTurnRow) => `${turn.status}: ${turn.errorText ?? ""} ${existsSync(turn.stderrPath) ? readFileSync(turn.stderrPath, "utf8").slice(-800) : ""}`;
  const leftovers = (stateRoot: string, threadId: string) => readdirSync(join(stateRoot, "direct-chat", "turns", threadId)).filter(n => /\.(acp|owned)\.json$/.test(n));

  test("it answers with its steps; a permission is allowed once inside the fence, a malformed one refused; each turn is a fresh session", async () => {
    const w = world(), host = w.host();
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "Write done.txt." });
      if (!made.ok) throw new Error(made.error);
      const first = await settled(host, made.thread.id);
      expect(first.status, said(first)).toBe("completed");
      expect(first.assistantText).toBe("Wrote done.txt.");
      expect(first.tools.map(t => [t.name, t.status])).toEqual([["Edit", "done"]]);
      expect(readFileSync(join(made.thread.clonePath, "done.txt"), "utf8")).toBe("ok\n");
      expect(host.getThreadRecord("alex", made.thread.id)?.providerSessionId).toBeNull();
      expect(leftovers(w.stateRoot, made.thread.id)).toEqual([]);

      const asked = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "2".repeat(32), prompt: "please ask permission" });
      if (!asked.ok) throw new Error(asked.error);
      const second = await settled(host, made.thread.id);
      expect(second.status, said(second)).toBe("completed");
      expect(JSON.parse(readFileSync(join(made.thread.clonePath, "permission.answer"), "utf8"))).toEqual({ outcome: { outcome: "selected", optionId: "yes-once" } });
      expect(second.tools.find(t => t.name === "Permission")).toMatchObject({ detail: "Allowed once: run npm test", status: "done" });
      expect(second.usage).toMatchObject({ inputTokens: 12, outputTokens: 3, costUsd: null });

      const bad = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "3".repeat(32), prompt: "now a bad permission" });
      if (!bad.ok) throw new Error(bad.error);
      const third = await settled(host, made.thread.id);
      expect(third.status, said(third)).toBe("completed");
      expect(JSON.parse(readFileSync(join(made.thread.clonePath, "permission.answer"), "utf8"))).toMatchObject({ error: { code: -32602 } });
      expect(third.tools.find(t => t.name === "Permission")).toMatchObject({ detail: "Refused: run npm test", status: "error" });
      expect(leftovers(w.stateRoot, made.thread.id)).toEqual([]);
    } finally { host.close(); w.store.close(); }
  }, 180_000);

  test("an ACP turn running past 15 s completes (no hidden DEFAULT_TIMEOUT_MS kill)", async () => {
    const w = world(), host = w.host();
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "4".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "delay 16000" });
      if (!made.ok) throw new Error(made.error);
      const turn = await settled(host, made.thread.id, 60_000);
      expect(turn.status, said(turn)).toBe("completed");
      expect(turn.assistantText).toBe("Finished after delay.");
      expect(leftovers(w.stateRoot, made.thread.id)).toEqual([]);
    } finally { host.close(); w.store.close(); }
  }, 120_000);

  test("an ACP turn resets its idle watchdog on activity and fails plainly when silent", async () => {
    const w = world();
    let capturedSpec = "";
    const host = new DirectChatHost(w.store, {
      stateRoot: w.stateRoot,
      spawnTurn: input => {
        capturedSpec = input.args[input.args.indexOf("--spec") + 1]!;
        // Hand custody to runAcpTurn itself (pid null until runAcpTurn starts).
        return { pid: process.pid, pgid: process.pid, startIdentity: "test" };
      },
    });
    try {
      // 1. Active agent pulsing past a short idle limit completes (no wall-clock cap). The limit also covers starting
      // the fenced agent, so it leaves room for that; the pulses together still outlast it.
      const active = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "5".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "pulse 5 1500" });
      if (!active.ok) throw new Error(active.error);
      const activeLines: Record<string, unknown>[] = [];
      expect(await runAcpTurn(capturedSpec, line => activeLines.push(line), { idleTimeoutMs: 5_000 })).toBe(0);
      expect(activeLines.at(-1)).toEqual({ kind: "done" });
      expect(activeLines.filter(l => l["kind"] === "text").map(l => l["delta"]).join("")).toBe("Step 1 Step 2 Step 3 Step 4 Step 5");
      expect(leftovers(w.stateRoot, active.thread.id)).toEqual([]);

      // 2. Silent agent exceeds the idle limit and surfaces a plain timeout message.
      w.store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', finished_at = ? WHERE id = ?").run(T0.toISOString(), active.turn.id);
      w.store.handle.prepare("UPDATE direct_chat_custody SET settled_at = ? WHERE turn_id = ?").run(T0.toISOString(), active.turn.id);
      const silent = await host.sendMessage({ owner: "alex", threadId: active.thread.id, requestId: "6".repeat(32), prompt: "stall silently" });
      if (!silent.ok) throw new Error(silent.error);
      const silentLines: Record<string, unknown>[] = [];
      expect(await runAcpTurn(capturedSpec, line => silentLines.push(line), { idleTimeoutMs: 1_000 })).toBe(1);
      expect(silentLines.at(-1)).toEqual({
        kind: "failed",
        message: "OpenCode made no progress for 1 second and was stopped. Send your message again to retry.",
      });
      expect(leftovers(w.stateRoot, active.thread.id)).toEqual([]);
    } finally { host.close(); w.store.close(); }
  }, 120_000);

  test("a stop cancels the turn and ends the command its agent started", async () => {
    const w = world(), host = w.host();
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "sleep 120" });
      if (!made.ok) throw new Error(made.error);
      const pidFile = join(made.thread.clonePath, "slow.pid");
      const child = Number(await until("the agent's command to start", () => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim()));
      expect(host.stopThread("alex", made.thread.id).ok).toBe(true);
      const turn = await settled(host, made.thread.id, 30_000);
      expect(turn.status, said(turn)).toBe("stopped");
      expect(() => process.kill(child, 0)).toThrow();
      expect(leftovers(w.stateRoot, made.thread.id)).toEqual([]);
    } finally { host.close(); w.store.close(); }
  }, 120_000);

  test("the host restarts mid-turn and the turn finishes, its folders and its project tools its own", async () => {
    const w = world(), first = w.host();
    // The chat's person, and a project tool its turn is handed at session/new by the turn's own process.
    expect(addApprover(w.store, "alex", T0)).toMatchObject({ ok: true });
    expect(addToolTo(w.store, w.repo, { name: "linear", transport: "http", command: null, args: [], url: "https://linear.example.test/mcp", secrets: [], bearer: null, headerSecrets: {}, about: "Linear" }, "catalog", "alex", T0)).toMatchObject({ ok: true });
    const made = await first.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "wait for go" });
    if (!made.ok) { first.close(); w.store.close(); throw new Error(made.error); }
    await until("the agent to wait", () => existsSync(join(made.thread.clonePath, "waiting")));
    const processRecord = w.store.handle.prepare("SELECT t.pid, c.agent_pid, c.agent_pgid, c.agent_start FROM direct_chat_turn t JOIN direct_chat_custody c ON c.turn_id = t.id WHERE t.id = ?").get(made.turn.id)!;
    expect(processRecord["pid"]).toBe(made.turn.pid);
    expect(processRecord["agent_pid"]).toBeTypeOf("number");
    expect(processRecord["agent_pgid"]).toBe(processRecord["agent_pid"]);
    expect(processRecord["agent_start"]).toBeTypeOf("string");
    first.close(); await first.drainPendingCleanups();
    const owned = JSON.parse(readFileSync(join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.owned.json`), "utf8")) as { temp: string; tools: string };
    expect(existsSync(owned.temp)).toBe(true);
    // Its session was offered the tool through the launcher, whose file names the broker and the turn's token only.
    const offered = JSON.parse(readFileSync(join(made.thread.clonePath, "mcp.servers.json"), "utf8")) as { name: string; args: string[] }[];
    expect(offered.map(one => one.name)).toEqual(["linear"]);
    expect(offered[0]!.args[1]!.startsWith(`${owned.tools}/`)).toBe(true);
    const broker = (JSON.parse(readFileSync(offered[0]!.args[1]!, "utf8")) as { spec: { url: string } }).spec.url;
    expect(directChatTools(w.store, made.turn.id)).toEqual({ agent: "opencode", tools: [{ name: "linear", digest: expect.any(String) }], skipped: [] });
    // The host restarted, and the turn's broker still answers (a key it doesn't hold is turned away). On a Mac the
    // address the agent was handed is the broker's own port, reachable from here too; on Linux it is the sandbox's relay,
    // which only the agent inside reaches (its answer is below).
    const outside = process.platform === "darwin";
    if (outside) expect((await fetch(broker, { method: "POST" })).status).toBe(401);
    const next = w.host();
    try {
      writeFileSync(join(made.thread.clonePath, "go"), "");
      const turn = await settled(next, made.thread.id);
      expect(turn.status, said(turn)).toBe("completed");
      expect(turn.assistantText).toBe("Went.");
      // From inside its sandbox, after the restart, the agent reached its broker at the address it was handed.
      expect(readFileSync(join(made.thread.clonePath, "broker.status"), "utf8")).toBe("401");
      expect(existsSync(owned.temp)).toBe(false);
      // Ended with the turn: its launch folder removed and its broker gone.
      expect(existsSync(owned.tools)).toBe(false);
      if (outside) await expect(fetch(broker, { method: "POST" })).rejects.toThrow();
    } finally { next.close(); w.store.close(); }
  }, 120_000);

  test("inside the real sandbox: an ACP chat's clone is its own; the database, another chat, the project and the open network are not", async () => {
    const w = world(), host = w.host();
    try {
      const mine = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "1".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "Write done.txt." });
      const other = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: "2".repeat(32), repo: w.repo, provider: "opencode", modelId: "fake/model", prompt: "Write done.txt." });
      if (!mine.ok || !other.ok) throw new Error("chats didn't start");
      await settled(host, mine.thread.id); await settled(host, other.thread.id);
      writeFileSync(join(other.thread.clonePath, "other-secret.txt"), "other chat secret\n");
      const made = await directChatAcpFence(w.store)({ stateRoot: w.stateRoot, repo: w.repo, clone: mine.thread.clonePath, gitDir: mine.thread.gitDir!, provider: "opencode" });
      if (!("plan" in made)) throw new Error(made.problem);
      const { launch, temp } = made.plan;
      dirs.push(temp);
      // As the turn runs it: a proxy port the agent may use, its tool broker's port and launch folder, and nothing else of
      // the network — another local service stays out of reach.
      const tools = await deliverTools("opencode", { tools: [{ spec: { name: "linear", transport: "http", command: null, args: [], url: "https://linear.example.test/mcp", secrets: [], bearer: null, headerSecrets: {}, about: "Linear" }, digest: "d", values: {} }], skipped: [] });
      const service = createServer((_q, a) => { a.end("other"); });
      await new Promise<void>(done => service.listen(0, "127.0.0.1", () => done()));
      const otherPort = (service.address() as { port: number }).port;
      const grants = { ...launch.fenceGrants, network: { mode: "allowlist" as const, proxyPort: 9, brokerPorts: [], loopback: "proxy-only" as const, socketRoots: made.plan.socketRoots, token: "t" } };
      let reach: string[];
      try {
        const fenced = withChatTools(grants, tools);
        // The broker as the agent is handed it (its launch file): its own port on a Mac; on Linux the sandbox's second
        // relay, which leads to it (withChatTools moves the address there).
        const broker = (JSON.parse(readFileSync(join(tools.privateDir!, "linear.json"), "utf8")) as { spec: { url: string } }).spec.url;
        reach = await inTurnSandboxAsync([
          `cat "${join(tools.privateDir!, "linear.json")}" >/dev/null 2>&1 && echo launch-file-read`,
          `curl -s -o /dev/null -m 5 --noproxy '*' -w 'broker-%{http_code}\\n' -X POST ${broker}`,
          `curl -s -m 5 --noproxy '*' http://127.0.0.1:${otherPort}/ >/dev/null 2>&1 && echo other-local-reached || echo other-local-refused`,
        ].join("\n"), launch.fence, fenced, mine.thread.clonePath, temp);
      } finally { tools.cleanup(); service.close(); }
      expect(reach).toEqual(["launch-file-read", "broker-401", "other-local-refused"]);
      const seen = inTurnSandbox([
        `cat README.md`,
        `touch made-by-chat.txt && echo clone-written`,
        `touch "${temp}/scratch" && echo temp-written`,
        `cat "${join(w.root, "state.db")}" >/dev/null 2>&1 || echo database-refused`,
        `cat "${join(other.thread.clonePath, "other-secret.txt")}" 2>/dev/null || echo other-chat-refused`,
        `cat "${join(w.repo, "README.md")}" 2>/dev/null || echo project-refused`,
        `touch "${join(w.root, "outside.txt")}" 2>/dev/null || echo outside-write-refused`,
        `printf x >> "${join(mine.thread.gitDir!, "config")}" 2>/dev/null || echo git-config-write-refused`,
        `curl -s -m 5 --noproxy '*' https://1.1.1.1/ >/dev/null 2>&1 || echo direct-network-refused`,
      ].join("\n"), launch.fence, grants, mine.thread.clonePath, temp);
      expect(seen).toEqual(["# Payments", "Line one", "clone-written", "temp-written", "database-refused", "other-chat-refused", "project-refused", "outside-write-refused", "git-config-write-refused", "direct-network-refused"]);
    } finally { host.close(); w.store.close(); }
  }, 180_000);
});
