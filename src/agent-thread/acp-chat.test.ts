/**
 * Direct Chat with an ACP agent, from the host's side (docs/every-agent-plan.md step 3): admission at every spawn, the
 * turn spec, replay (fresh session, earlier turns in the prompt, a note when they are trimmed), the stop, and who owns
 * a turn's folders. The turn process itself, with a stand-in agent inside the real sandbox, is acp-turn.slow.test.ts.
 */
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { launchOf } from "../acp-attest.js";
import { agentUsesOf, type DetectedAgent } from "../agent-detect.js";
import { NO_GRANTS } from "../agent-fence.js";
import { NETWORK_POLICY_VERSION } from "../egress.js";
import { addToolTo, setToolSecrets } from "../project-tools.js";
import { register } from "../runner.js";
import { openStore, type Store } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { acpChatModels, acpTurnSpecFrom, type AcpTurnSpec } from "./acp-chat.js";
import { ACP_TURN_IDLE_TIMEOUT_MS, acpTurnFailure, acpTurnLines, runAcpTurn } from "./acp-turn.js";
import { DirectChatHost, parseDirectChatLine } from "./direct-host.js";
import type { DirectChatAcpFenceFn } from "./fence.js";

const T0 = new Date("2026-12-02T10:00:00.000Z");
const FIXTURE = join(import.meta.dirname, "..", "..", "test", "fixtures", "fake-acp-agent.mjs");
const line = (body: Record<string, unknown>) => `${JSON.stringify({ acpTurn: 1, ...body })}\n`;

type World = { root: string; repo: string; store: Store; stateRoot: string; agent: string; custody: FakeCustody; specs: AcpTurnSpec[]; spawned: { binary: string; args: string[]; env: NodeJS.ProcessEnv; logPath: string }[]; fenced: string[]; host: (extra?: object) => DirectChatHost };

describe("Direct Chat with an ACP agent: the host", () => {
  const dirs: string[] = [];
  afterEach(() => cleanTempDirs(dirs));

  function world(): World {
    const root = mkTempDir(dirs, "dc-acp-"), repo = makeGitRepo(root), store = openStore(join(root, "state", "orders.db")), stateRoot = join(root, "state");
    register(store, { name: "laptop", host: hostname(), capacity: 1, repos: [repo], now: T0, newToken: () => "tok-laptop" });
    mkdirSync(join(root, "agent"));
    const agent = join(root, "agent", "fake-acp");
    copyFileSync(FIXTURE, agent); chmodSync(agent, 0o755);
    const custody = new FakeCustody(), specs: AcpTurnSpec[] = [], spawned: World["spawned"] = [], fenced: string[] = [];
    let next = 700;
    // A plan of the fence's shape; the real fence is acp-turn.slow.test.ts's and fence.test.ts's.
    const acpFence: DirectChatAcpFenceFn = async input => {
      fenced.push(input.provider);
      const temp = realpathSync(mkdtempSync(join(tmpdir(), "so-net-")));
      dirs.push(temp);
      return { plan: { launch: { kind: "build", fence: ["/denied"], fenceGrants: { ...NO_GRANTS, guard: { databaseFile: store.databaseFile()!, checkout: input.clone } }, confinement: "required" }, temp, policy: { version: NETWORK_POLICY_VERSION, mode: "open", hosts: [], loopback: "any" }, socketRoots: [input.clone, temp] } };
    };
    const host = (extra: object = {}) => new DirectChatHost(store, {
      stateRoot, custody, bootId: () => "boot-1", locateBinary: () => null, acpFence,
      spawnTurn: i => {
        const spec = acpTurnSpecFrom(JSON.parse(readFileSync(i.args[i.args.indexOf("--spec") + 1]!, "utf8")));
        if (spec === null) throw new Error("unreadable spec");
        specs.push(spec); spawned.push({ binary: i.binary, args: i.args, env: i.env, logPath: i.logPath });
        const pid = fakePid(next++); custody.add(pid, pid, `start-${pid}`); return { pid, pgid: pid, startIdentity: `start-${pid}` };
      },
      ...extra,
    });
    return { root, repo, store, stateRoot, agent, custody, specs, spawned, fenced, host };
  }
  const check = (w: World, models = ["fake/model"]) => {
    const launch = launchOf(realpathSync(w.agent), process.env["PATH"] ?? "");
    if ("problem" in launch) throw new Error(launch.problem);
    return w.store.recordAcpAttestation({ provider: "opencode", runner: "laptop", launch, agent: { name: "FakeCode", version: "1.0.0" }, cliVersion: "1.0.0", models, checks: ["test"], recordedBy: "test" }, T0);
  };
  /** The running turn's log says it finished, and its process is gone. */
  const finish = (w: World, host: DirectChatHost, text: string) => {
    const at = w.spawned.at(-1)!, pid = [...w.custody.rows.keys()].at(-1)!;
    appendFileSync(at.logPath, line({ kind: "session", id: "ses_fake_1" }) + line({ kind: "text", delta: text }) + line({ kind: "done" }));
    w.custody.kill(pid); host.reconcileRunningTurns();
  };
  const ask = (host: DirectChatHost, repo: string, request: string, prompt: string, modelId = "") =>
    host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: request.repeat(32), repo, provider: "opencode", modelId, prompt });

  test("admission at every spawn: unchecked, unoffered model, revoked, changed launcher — each refused in words with the fix", async () => {
    const w = world(), host = w.host();
    try {
      const unchecked = await ask(host, w.repo, "1", "Hello", "fake/model");
      expect(unchecked).toMatchObject({ ok: false, status: 409 });
      if (!unchecked.ok) expect(unchecked.error).toBe("OpenCode hasn't passed its one-time check on this computer, so it can't chat yet. Check it first: run `toolroll agents check opencode --model fake/model`.");
      expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_thread").get()).toEqual({ n: 0 });
      check(w);
      const unoffered = await ask(host, w.repo, "2", "Hello", "fake/other");
      if (unoffered.ok) throw new Error("admitted a model the check never saw");
      expect(unoffered.error).toContain("OpenCode didn't offer fake/other when it was checked.");
      // No model chosen: the first its check recorded.
      const made = await ask(host, w.repo, "3", "Hello");
      if (!made.ok) throw new Error(made.error);
      expect(made.thread.modelId).toBe("fake/model");
      const spec = w.specs[0]!, launched = w.spawned[0]!;
      expect(spec).toMatchObject({ provider: "opencode", model: "fake/model", expect: { name: "FakeCode", version: "1.0.0" }, argv: ["acp", "--pure"], authMethod: null, runner: "laptop" });
      expect(spec.launch.prefix.at(-1)).toBe(realpathSync(w.agent));
      // The turn process is this build's own CLI with its own small environment; the agent's environment rides the spec.
      expect(launched.binary).toBe(process.execPath);
      expect(launched.args.slice(-4, -1)).toEqual(["internal", "acp-turn", "--spec"]);
      expect(Object.keys(launched.env).sort()).toEqual(expect.arrayContaining(["ELECTRON_RUN_AS_NODE", "HOME", "PATH"]));
      expect(Object.keys(launched.env).filter(k => !["ELECTRON_RUN_AS_NODE", "HOME", "PATH", "TMPDIR", "LANG"].includes(k))).toEqual([]);
      expect(Object.keys(spec.env).filter(k => /NODE_OPTIONS|PYTHONPATH|DYLD_|LD_PRELOAD|TOKEN|API_KEY|SECRET/.test(k))).toEqual([]);
      expect(spec.env["TMPDIR"]).toBe(spec.owned.temp);
      finish(w, host, "Hi there.");
      // A replay agent's session id is never kept.
      expect(host.getThreadRecord("alex", made.thread.id)?.providerSessionId).toBeNull();
      // Revoked: refused at the next turn's start, before any fence is made.
      w.store.revokeAcpAttestation("opencode", "laptop", "alex", T0);
      const revoked = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "4".repeat(32), prompt: "Again" });
      if (revoked.ok) throw new Error("a revoked check still started a turn");
      expect(revoked.error).toContain("hasn't passed its one-time check on this computer");
      // A launcher changed since its check: refused, whatever the record says.
      check(w);
      appendFileSync(w.agent, "\n// changed\n");
      const changed = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "5".repeat(32), prompt: "Again" });
      if (changed.ok) throw new Error("a changed launcher still started a turn");
      expect(changed.error).toMatch(/^OpenCode changed since it was checked \(.*\), so nothing was started\. Check it again: run `toolroll agents check opencode --model fake\/model`\.$/);
      expect(w.store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_turn").get()).toEqual({ n: 1 });
      expect(w.fenced).toEqual(["opencode"]);
      // Checked again as it now is: it chats.
      check(w);
      const again = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: "6".repeat(32), prompt: "Again" });
      expect(again.ok).toBe(true);
    } finally { host.close(); w.store.close(); }
  });

  test("billing as the operator declared it for the checked agent, runner and model: a plan chats under a hard budget; undeclared or metered doesn't", async () => {
    const w = world(), host = w.host();
    try {
      check(w, ["fake/model", "fake/other"]);
      w.store.setBudget({ scope: "person", key: "alex", limitMicrousd: 50_000_000, hardStop: true }, "alex", T0);
      const charges = () => Number(w.store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_spend").get()!["n"]);
      // Undeclared: untrusted, so the hard budget holds it.
      const undeclared = await ask(host, w.repo, "1", "Hello", "fake/model");
      expect(undeclared).toMatchObject({ ok: false, error: expect.stringMatching(/doesn't report what its chats cost, and alex's budget covers this chat/) });
      // A plan declared for another model, or on another runner, pays for nothing here.
      w.store.declareAcpBilling({ provider: "opencode", runner: "laptop", model: "fake/other", kind: "plan", by: "alex" }, T0);
      w.store.declareAcpBilling({ provider: "opencode", runner: "elsewhere", model: "fake/model", kind: "plan", by: "alex" }, T0);
      expect((await ask(host, w.repo, "2", "Hello", "fake/model")).ok).toBe(false);
      // Declared plan for exactly this agent, runner and model: it chats under the budget, as its builds run, with no charge.
      w.store.declareAcpBilling({ provider: "opencode", runner: "laptop", model: "fake/model", kind: "plan", by: "alex" }, T0);
      const plan = await ask(host, w.repo, "3", "Hello", "fake/model");
      if (!plan.ok) throw new Error(plan.error);
      expect(charges()).toBe(0);
      finish(w, host, "Hi.");
      // Declared metered again: the next turn is held by the budget.
      w.store.declareAcpBilling({ provider: "opencode", runner: "laptop", model: "fake/model", kind: "metered", by: "alex" }, T0);
      const metered = await host.sendMessage({ owner: "alex", threadId: plan.thread.id, requestId: "4".repeat(32), prompt: "Again" });
      expect(metered).toMatchObject({ ok: false, error: expect.stringMatching(/doesn't report what its chats cost/) });
    } finally { host.close(); w.store.close(); }
  });

  test("the turn spec asks for the chat's tools by its project and person, and carries no tool's secret", async () => {
    const w = world(), host = w.host(), secret = ["notes", "secret", "3c".repeat(16)].join("-"), secrets = join(w.root, "secrets");
    try {
      check(w);
      mkdirSync(secrets);
      expect(addToolTo(w.store, w.repo, { name: "notes", transport: "http", command: null, args: [], url: "https://notes.example.test/mcp", secrets: [{ name: "NOTES_TOKEN", optional: false }], bearer: "NOTES_TOKEN", headerSecrets: {}, about: "Notes" }, "custom", "alex", T0, { home: secrets })).toMatchObject({ ok: true });
      setToolSecrets(w.repo, "notes", { NOTES_TOKEN: secret }, secrets);
      const made = await ask(host, w.repo, "1", "Hello");
      if (!made.ok) throw new Error(made.error);
      const spec = w.specs[0]!;
      // The turn prepares its own tools from Toolroll's records (acp-turn.ts); the host hands it only whose and which.
      expect(spec.tools).toEqual({ turnId: made.turn.id, threadId: made.thread.id, person: "alex", repo: w.repo });
      expect(spec.untrusted).toEqual([realpathSync(made.thread.clonePath), made.thread.gitDir]);
      expect(spec.owned.tools).toBeUndefined();
      const written = JSON.stringify(spec);
      expect(written).not.toContain(secret);
      expect(written).not.toContain("NOTES_TOKEN\":\"");
    } finally { host.close(); w.store.close(); }
  });

  test("replay: a fresh session every turn with the earlier turns in its prompt, and a plain note when they are trimmed", async () => {
    const w = world(), host = w.host();
    try {
      check(w);
      const made = await ask(host, w.repo, "1", "first question");
      if (!made.ok) throw new Error(made.error);
      finish(w, host, "first answer");
      for (let n = 2; n <= 8; n++) {
        const sent = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: n.toString(16).repeat(32), prompt: `question ${n}` });
        if (!sent.ok) throw new Error(sent.error);
        if (n < 8) finish(w, host, `answer ${n}`);
      }
      const second = w.specs[1]!, eighth = w.specs[7]!;
      // Every turn is a first turn: the workspace boundary, then what came before.
      expect(second.prompt).toContain("[Workspace boundary:");
      expect(second.prompt).toContain("[Context handed off from earlier turns in this chat:]\nUser: first question\nAssistant: first answer");
      expect(second.prompt.endsWith("question 2")).toBe(true);
      expect(second.notice).toBeNull();
      expect(eighth.prompt).toContain("(1 earlier turn was left out)");
      expect(eighth.prompt).not.toContain("first question");
      expect(eighth.prompt).toContain("User: question 2\nAssistant: answer 2");
      expect(eighth.notice).toBe("OpenCode starts fresh each turn and was given the last 6 exchanges of this chat; 1 older one was left out.");
      // The note is shown on the turn, in those words.
      appendFileSync(w.spawned.at(-1)!.logPath, line({ kind: "notice", text: eighth.notice! }));
      host.drainRunningTurnLogs();
      const turn = host.getThread("alex", made.thread.id)!.turns.at(-1)!;
      expect(turn.tools.map(t => [t.name, t.detail])).toEqual([["Note", eighth.notice]]);
    } finally { host.close(); w.store.close(); }
  });

  test("a stop goes to the turn's own process; host close leaves a live turn's folders, and a killed turn's are removed once it's gone", async () => {
    const w = world(), host = w.host();
    try {
      check(w);
      const made = await ask(host, w.repo, "1", "work");
      if (!made.ok) throw new Error(made.error);
      const spec = w.specs[0]!, leader = [...w.custody.rows.keys()][0]!;
      const agentPid = fakePid(790);
      w.custody.rows.set(agentPid, { pid: agentPid, ppid: leader, pgid: agentPid, uid: 501, start: "start-agent", zombie: false });
      // The host restarts under the live turn: nothing of the turn's is removed.
      host.close(); await host.drainPendingCleanups();
      expect(existsSync(spec.owned.temp)).toBe(true);
      const owned = join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.owned.json`);
      expect(existsSync(owned)).toBe(true);
      const next = w.host();
      try {
        // The stop goes to the turn's own process, which cancels its agent; the agent is never signalled first.
        expect(next.stopThread("alex", made.thread.id).ok).toBe(true);
        expect(w.custody.signaled[0]).toEqual({ signal: "SIGTERM", targets: [{ pid: leader, start: `start-${leader}` }] });
        // It ended before it could clean up: what it owned is removed once its process is gone.
        w.custody.kill(agentPid);
        next.reconcileRunningTurns();
        expect(existsSync(spec.owned.temp)).toBe(false);
        expect(existsSync(owned)).toBe(false);
        expect(next.getThread("alex", made.thread.id)!.turns[0]!.status).toBe("stopped");
      } finally { next.close(); }
    } finally { w.store.close(); }
  });

  test("the turn re-checks its agent itself: a check revoked after the host spawned it starts nothing, and it leaves nothing", async () => {
    const w = world(), host = w.host();
    try {
      check(w);
      const made = await ask(host, w.repo, "1", "Hello");
      if (!made.ok) throw new Error(made.error);
      const spec = w.specs[0]!, specPath = join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.acp.json`);
      // The fake spawn never ran the turn: run it here, after the check was revoked.
      writeFileSync(specPath, JSON.stringify(spec), { mode: 0o600 });
      w.store.revokeAcpAttestation("opencode", "laptop", "alex", T0);
      const said: Record<string, unknown>[] = [];
      expect(await runAcpTurn(specPath, one => said.push(one))).toBe(1);
      expect(said).toEqual([{ kind: "failed", message: "OpenCode's check was revoked or replaced before this turn started, so nothing was started. Check it again: run `toolroll agents check opencode --model fake/model`." }]);
      expect(existsSync(specPath)).toBe(false);
      expect(existsSync(spec.owned.temp)).toBe(false);
      expect(existsSync(join(w.stateRoot, "direct-chat", "turns", made.thread.id, `${made.turn.id}.owned.json`))).toBe(false);
    } finally { host.close(); w.store.close(); }
  });

  test("the turn log's lines and the inventory's chat readiness", () => {
    const steps = new Map<string, { name: string; detail: string }>();
    expect(acpTurnLines({ sessionUpdate: "tool_call", toolCallId: "t1", title: "run npm test", kind: "execute", status: "pending" }, steps)).toEqual([{ kind: "message_start" }, { kind: "tool", id: "t1", name: "Run", detail: "run npm test", status: "running" }]);
    expect(acpTurnLines({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" }, steps)).toEqual([{ kind: "tool_status", id: "t1", status: "done" }]);
    // ACP web search (Antigravity `search_web`) normalizes to "Web search" with "Searched the web for …" even when the query arrives in a later update.
    expect(acpTurnLines({ sessionUpdate: "tool_call", toolCallId: "ws1", title: "search_web", kind: "search", status: "pending" }, steps)).toEqual([
      { kind: "message_start" },
      { kind: "tool", id: "ws1", name: "Web search", detail: "Searched the web", status: "running" },
    ]);
    expect(acpTurnLines({ sessionUpdate: "tool_call_update", toolCallId: "ws1", status: "in_progress", rawInput: { Query: "vitest workspace" } }, steps)).toEqual([
      { kind: "tool", id: "ws1", name: "Web search", detail: "Searched the web for vitest workspace", status: "running" },
    ]);
    expect(acpTurnLines({ sessionUpdate: "tool_call_update", toolCallId: "ws1", status: "completed" }, steps)).toEqual([
      { kind: "tool_status", id: "ws1", status: "done" },
    ]);
    expect(acpTurnLines({ sessionUpdate: "permission", toolCallId: "t1", title: "run npm test", kind: "execute", granted: true }, steps)[0]).toMatchObject({ name: "Permission", detail: "Allowed once: run npm test", status: "done" });
    expect(acpTurnLines({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } }, steps)).toEqual([{ kind: "text", delta: "Hi" }]);
    expect(acpTurnLines({ sessionUpdate: "usage_update", used: 1200, size: 200000 }, steps)).toEqual([{ kind: "usage", usage: { contextTokens: 1200, contextWindow: 200000 } }]);
    // The host reads only lines the turn wrote; a priced cost never rides them.
    const entries = [{ content: "Check refunds", status: "in_progress", priority: "high" }];
    const plan = { kind: "plan", steps: [{ title: "Check refunds", state: "in_progress" }] };
    const acp = acpTurnLines({ sessionUpdate: "plan", entries }, steps)[0]!;
    expect(parseDirectChatLine(line(acp), "opencode")).toEqual([plan]);
    const claude = { type: "assistant", message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos: entries } }] } };
    expect(parseDirectChatLine(JSON.stringify(claude), "claude")).toContainEqual(plan);
    expect(parseDirectChatLine(JSON.stringify({ ...claude, parent_tool_use_id: "child" }), "claude")).not.toContainEqual(plan);
    expect(parseDirectChatLine(line({ kind: "plan", entries: Array(33).fill(entries[0]) }), "opencode")).toEqual([{ kind: "plan", steps: [] }]);
    expect(parseDirectChatLine(line({ kind: "usage", usage: { inputTokens: 5, costUsd: 3 } }), "opencode")).toEqual([{ kind: "usage", usage: { inputTokens: 5 }, cumulative: true }]);
    expect(parseDirectChatLine(JSON.stringify({ type: "result", result: "spoofed" }), "opencode")).toEqual([]);
    expect(parseDirectChatLine(line({ kind: "failed", message: "OpenCode declined to answer." }), "opencode")).toEqual([{ kind: "failed", message: "OpenCode declined to answer." }]);
    expect(acpTurnFailure({ provider: "opencode", model: "fake/model" }, { code: 124, stderr: "", notFound: false, timedOut: true }, "")).toBe(
      `OpenCode made no progress for ${Math.round(ACP_TURN_IDLE_TIMEOUT_MS / 60_000)} minutes and was stopped. Send your message again to retry.`,
    );
    expect(acpTurnFailure({ provider: "opencode", model: "fake/model" }, { code: 124, stderr: "", notFound: false, timedOut: true }, "", 1_500)).toBe(
      "OpenCode made no progress for 2 seconds and was stopped. Send your message again to retry.",
    );
    const opencode: DetectedAgent = { id: "opencode", name: "OpenCode", state: "signed-in", how: "login file", signIn: null, ready: false, next: null };
    expect(agentUsesOf(opencode, [opencode]).chat).toMatchObject({ supported: true, ready: false, mark: "check it first" });
    expect(agentUsesOf(opencode, [opencode], { acpChatModels: () => [] }).chat).toMatchObject({ ready: false, mark: "check it first" });
    expect(agentUsesOf(opencode, [opencode], { acpChatModels: () => ["fake/model"] }).chat).toMatchObject({ supported: true, ready: true });
    expect(agentUsesOf({ ...opencode, state: "not-installed" }, [opencode], { acpChatModels: () => ["fake/model"] }).chat).toMatchObject({ ready: false, mark: "not installed" });
  });

  test("a check on another machine's runner doesn't admit a chat here", () => {
    const w = world();
    try {
      register(w.store, { name: "elsewhere", host: "another-machine.example", capacity: 1, repos: [w.repo], now: T0, newToken: () => "tok-elsewhere" });
      const launch = launchOf(realpathSync(w.agent), process.env["PATH"] ?? "");
      if ("problem" in launch) throw new Error(launch.problem);
      w.store.recordAcpAttestation({ provider: "opencode", runner: "elsewhere", launch, agent: { name: "FakeCode", version: "1.0.0" }, cliVersion: "1.0.0", models: ["fake/model"], checks: ["test"], recordedBy: "test" }, T0);
      expect(acpChatModels(w.store)("opencode")).toBeNull();
      check(w);
      expect(acpChatModels(w.store)("opencode")).toEqual(["fake/model"]);
    } finally { w.store.close(); }
  });
});
