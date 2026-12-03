/** Direct Chat with OpenRouter (openrouter-chat.ts): its launch is the builders' Codex-on-OpenRouter config with the key in
 * the environment only; its models are OpenRouter's tool-using ones, each with its price; a turn is priced with the
 * prices pinned at admission; a resumed Codex session's running total is charged only by what each turn added, across
 * a restart; and a refusal says why before anything starts. Fake agents, as the other host tests use. */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { adapterFor, ALL_CREDENTIAL_ENV, openRouterCodexArgs, OPENROUTER_ENV_KEY } from "../provider.js";
import { openStore, type Store } from "../store.js";
import { adoptLeadOpenRouterKey, openRouterCredentialKey, saveOpenRouterKey } from "../openrouter-key.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import type { ChatTurnSpec } from "./chat-turn.js";
import { directChatCapArgs } from "./chat-spend.js";
import { DirectChatHost } from "./direct-host.js";
import { admitOpenRouterChat, openRouterChatDefaultModel, openRouterChatModelOptions, openRouterChatModels } from "./openrouter-chat.js";
import { buildProviderCommand, directChatPostureOf, parseDirectChatLine } from "./providers.js";
import { chatToolRoute } from "./chat-tools.js";

const T0 = new Date("2026-12-02T12:00:00.000Z");
const KEY = "sk-or-v1-chat-test-0000000000000000000000";
const hex = (c: string) => c.repeat(32);
const dirs: string[] = [];
afterEach(() => cleanTempDirs(dirs));

/** A store holding OpenRouter's catalogue as Toolroll last loaded it: two models with tools, one without. */
function world() {
  const root = mkTempDir(dirs, "dc-or-"), repo = makeGitRepo(root), file = join(root, "state.db"), store = openStore(file);
  const seen = store.handle.prepare("INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at) VALUES ('openrouter', ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const at = "2026-11-01T00:00:00.000Z";
  seen.run("deepseek/deepseek-v4", "DeepSeek V4", 0.3, 1.2, 128_000, 1, at, at, at);
  seen.run("anthropic/claude-sonnet-5", "Claude Sonnet 5", 3, 15, 1_000_000, 1, at, at, at);
  seen.run("some/text-only", "Text Only", 0.1, 0.1, 8_000, 0, at, at, at);
  return { root, repo, file, store };
}

function hostOf(store: Store, root: string, key: () => string | null = () => KEY, custody = new FakeCustody()) {
  const spawned: { args: string[]; env: NodeJS.ProcessEnv; logPath: string }[] = [];
  let pid = 700;
  const host = new DirectChatHost(store, {
    stateRoot: join(root, "state"), custody, bootId: () => "boot-1", locateBinary: () => "/fake/codex", now: () => T0, openRouterKey: key,
    cliFence: async () => ({ plan: { launch: { kind: "build", fence: [], fenceGrants: { readable: [], readOnly: [], lookup: [] }, confinement: "required" }, temp: mkTempDir(dirs, "so-net-"), policy: { version: 1, mode: "allowlist", hosts: [], loopback: "proxy-only" } as never, socketRoots: [] } }),
    spawnTurn: input => {
      const spec = JSON.parse(readFileSync(input.args.at(-1)!, "utf8")) as ChatTurnSpec;
      const args = directChatCapArgs(spec.provider, buildProviderCommand({ provider: spec.provider, modelId: spec.model, prompt: spec.prompt, sessionId: spec.sessionId, fenced: true }), spec.capMicrousd)!;
      spawned.push({ args, env: { ...spec.env, ...input.env }, logPath: input.logPath });
      mkdirSync(dirname(input.logPath), { recursive: true }); writeFileSync(input.logPath, "", { mode: 0o600 });
      const id = fakePid(pid++); custody.add(id, id, `s-${id}`); return { pid: id, pgid: id, startIdentity: `s-${id}` };
    },
  });
  return { host, spawned, custody };
}

const charge = (store: Store, turn: string) => store.handle.prepare("SELECT * FROM direct_chat_spend WHERE turn_id = ?").get(turn) as Record<string, unknown>;
const started = (session: string) => JSON.stringify({ type: "thread.started", thread_id: session });
const done = (input: number, output: number) => JSON.stringify({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } });
const ASK = { phase: "build" as const, brief: "do the thing", model: "deepseek/deepseek-v4", maxTurns: 40, permissionMode: "auto", skipPermissions: false, resumeSession: null };

/** Whether `inner` appears in `outer` as one unbroken run. */
const runOf = (outer: readonly string[], inner: readonly string[]): number => outer.findIndex((_, at) => inner.every((one, i) => outer[at + i] === one));

describe("the launch", () => {
  test("is the builders' OpenRouter config on Codex chat's own line, before the tools; the key is never on it", () => {
    const shared = openRouterCodexArgs();
    const build = adapterFor("openrouter").argv(ASK);
    const chat = buildProviderCommand({ provider: "openrouter", modelId: "deepseek/deepseek-v4", prompt: "hi", sessionId: null, toolArgv: ["-c", "mcp_servers.x.command=\"t\""] });
    const codex = buildProviderCommand({ provider: "codex", modelId: "deepseek/deepseek-v4", prompt: "hi", sessionId: null, toolArgv: ["-c", "mcp_servers.x.command=\"t\""] });
    // The shared part is exactly the builders': the same run of settings in both.
    expect(runOf(build, shared)).toBeGreaterThanOrEqual(0);
    expect(runOf(chat, shared)).toBeGreaterThanOrEqual(0);
    // Otherwise it is Codex chat's line, with the shared settings ahead of the tools (whose policy stays the last word).
    const at = runOf(chat, shared);
    expect([...chat.slice(0, at), ...chat.slice(at + shared.length)]).toEqual(codex);
    expect(chat.indexOf("mcp_servers.x.command=\"t\"")).toBeGreaterThan(at);
    expect(adapterFor("openrouter").binary).toBe("codex");
    expect(chat.join(" ")).not.toContain("sk-");
    // Resumed, it resumes its session as Codex does; an OpenRouter model takes no effort setting.
    const resumed = buildProviderCommand({ provider: "openrouter", modelId: "deepseek/deepseek-v4", effort: "high", prompt: "hi", sessionId: "s-1" });
    expect(resumed.slice(0, 3)).toEqual(["exec", "resume", "s-1"]);
    expect(resumed.join(" ")).not.toContain("model_reasoning_effort");
  });

  test("through the host: the key rides only the turn's environment, as a build's does, and no other credential", async () => {
    const { root, repo, store } = world();
    const { host, spawned, custody } = hostOf(store, root);
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider: "openrouter", modelId: "deepseek/deepseek-v4", prompt: "Fix the header" });
      expect(made.ok).toBe(true); if (!made.ok) return;
      const [one] = spawned;
      expect(runOf(one!.args, openRouterCodexArgs())).toBeGreaterThanOrEqual(0);
      expect(one!.args.some(arg => arg.includes(KEY))).toBe(false);
      expect(one!.env[OPENROUTER_ENV_KEY]).toBe(KEY);
      for (const name of ALL_CREDENTIAL_ENV.filter(name => name !== OPENROUTER_ENV_KEY)) expect(one!.env[name], name).toBeUndefined();
      // Its posture says, in plain words, what builders already disclose: Codex's commands can read the key.
      expect(directChatPostureOf("openrouter").detail).toMatch(/Commands Codex runs can read that key\./);
      // Its tools come the way an OpenRouter build's do.
      expect(chatToolRoute("openrouter")).toEqual({ via: "openrouter" });
    } finally { host.close(); store.close(); }
  });
});

describe("its models", () => {
  test("OpenRouter's catalogue kept to models with tool use, each labelled with its price; refusals say why", () => {
    const { store } = world();
    try {
      expect(openRouterChatModels(store).map(one => one.id).sort()).toEqual(["anthropic/claude-sonnet-5", "deepseek/deepseek-v4"]);
      expect(openRouterChatModelOptions(store).find(one => one.id === "deepseek/deepseek-v4")).toMatchObject({ provider: "openrouter", label: "DeepSeek V4 · $0.30 / $1.20 per million", efforts: [], contextWindow: 128_000 });
      expect(openRouterChatModelOptions(store).find(one => one.id === "anthropic/claude-sonnet-5")?.label).toBe("Claude Sonnet 5 · $3 / $15 per million");
      expect(openRouterChatDefaultModel(store)).not.toBe("");
      expect(admitOpenRouterChat(store, "deepseek/deepseek-v4", KEY)).toEqual({ ok: true });
      expect(admitOpenRouterChat(store, "deepseek/deepseek-v4", null)).toMatchObject({ ok: false, error: expect.stringContaining("toolroll keys set openrouter") });
      expect(admitOpenRouterChat(store, "some/text-only", KEY)).toMatchObject({ ok: false, error: "Text Only can't use tools on OpenRouter, and a chat needs them to run commands. Choose another model." });
      expect(admitOpenRouterChat(store, "nobody/lists-this", KEY)).toMatchObject({ ok: false, error: expect.stringContaining("doesn't list nobody/lists-this") });
      store.handle.prepare("DELETE FROM model_seen").run();
      expect(admitOpenRouterChat(store, "deepseek/deepseek-v4", KEY)).toMatchObject({ ok: false, error: expect.stringContaining("hasn't loaded OpenRouter's models yet") });
    } finally { store.close(); }
  });

  test("a chat on a model without tools, or with no key, is refused before anything starts and leaves nothing behind", async () => {
    for (const [model, key] of [["some/text-only", KEY], ["deepseek/deepseek-v4", null]] as const) {
      const { root, repo, store } = world();
      const { host, spawned, custody } = hostOf(store, root, () => key);
      try {
        const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("2"), repo, provider: "openrouter", modelId: model, prompt: "Fix it" });
        expect(made).toMatchObject({ ok: false, status: 409 });
        expect(spawned).toEqual([]);
        expect(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_thread").get()!["n"]).toBe(0);
      } finally { host.close(); store.close(); }
    }
  });

  test("a failed turn says plainly that OpenRouter couldn't finish it", () => {
    expect(parseDirectChatLine(JSON.stringify({ type: "turn.failed", error: { message: "No endpoints found that support tool use." } }), "openrouter"))
      .toEqual([{ kind: "failed", message: "OpenRouter couldn't finish this turn: No endpoints found that support tool use." }]);
  });
});

describe("billing", () => {
  test("priced from OpenRouter's catalogue, pinned at admission; resumed turns are charged only what they added, across a restart", async () => {
    const { root, repo, file, store } = world();
    const custody = new FakeCustody();
    const { host, spawned } = hostOf(store, root, () => KEY, custody);
    const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("3"), repo, provider: "openrouter", modelId: "deepseek/deepseek-v4", prompt: "Fix the header" });
    expect(made.ok).toBe(true); if (!made.ok) { host.close(); store.close(); return; }
    const thread = made.thread.id, first = made.turn.id;
    expect(charge(store, first)).toMatchObject({ state: "reserved", trust: "priced", source: "openrouter", ledger_provider: "openrouter", price_basis: "catalog", price_in_usd: 0.3, price_out_usd: 1.2, resumed_session: null });
    // Today's price changing after admission doesn't move the charge.
    store.handle.prepare("UPDATE model_seen SET input_usd = 99 WHERE id = 'deepseek/deepseek-v4'").run();
    appendFileSync(spawned[0]!.logPath, `${started("sess-1")}\n${done(10_000, 1_000)}\n`);
    host.drainRunningTurnLogs(); custody.rows.clear(); host.reconcileRunningTurns();
    expect(charge(store, first)).toMatchObject({ state: "settled", cost_basis: "estimated", tokens_in: 10_000, tokens_out: 1_000, settled_microusd: Math.round(10_000 * 0.3 + 1_000 * 1.2), session_id: "sess-1", session_in: 10_000, session_out: 1_000 });

    // The second turn resumes the session; Codex reports the session's running total, and only what it added is charged.
    const second = await host.sendMessage({ owner: "alex", threadId: thread, requestId: hex("4"), prompt: "And the footer" });
    expect(second.ok).toBe(true); if (!second.ok || !("turn" in second)) { host.close(); store.close(); return; }
    expect(spawned[1]!.args.slice(0, 3)).toEqual(["exec", "resume", "sess-1"]);
    expect(charge(store, second.turn.id)).toMatchObject({ resumed_session: "sess-1", price_in_usd: 99 });
    appendFileSync(spawned[1]!.logPath, `${started("sess-1")}\n${done(16_000, 1_500)}\n`);
    host.drainRunningTurnLogs(); custody.rows.clear(); host.reconcileRunningTurns();
    expect(charge(store, second.turn.id)).toMatchObject({ state: "settled", tokens_in: 6_000, tokens_out: 500, session_in: 16_000, session_out: 1_500, settled_microusd: 6_000 * 99 + 500 * 1.2 });

    // A third turn's whole log is written while Toolroll is down; the next host settles it once, from the database.
    const third = await host.sendMessage({ owner: "alex", threadId: thread, requestId: hex("5"), prompt: "And the nav" });
    expect(third.ok).toBe(true); if (!third.ok || !("turn" in third)) { host.close(); store.close(); return; }
    appendFileSync(spawned[2]!.logPath, `${started("sess-1")}\n${done(20_000, 2_000)}\n`);
    host.close(); store.close();
    const storeB = openStore(file), hostB = hostOf(storeB, root, () => KEY, custody).host;
    try {
      hostB.reconcileRunningTurns();
      expect(charge(storeB, third.turn.id)).toMatchObject({ state: "settled", tokens_in: 4_000, tokens_out: 500, session_in: 20_000 });
      // A replay of the log (offset rewound) settles nothing again.
      storeB.handle.prepare("UPDATE direct_chat_turn SET byte_offset = 0, status = 'running', finished_at = NULL WHERE id = ?").run(third.turn.id);
      hostB.drainRunningTurnLogs();
      expect(charge(storeB, third.turn.id)).toMatchObject({ state: "settled", tokens_in: 4_000, tokens_out: 500 });
      expect(() => storeB.handle.prepare("UPDATE direct_chat_spend SET session_in = 1 WHERE turn_id = ?").run(third.turn.id)).toThrow(/settles once/);
    } finally { hostB.close(); storeB.close(); }
  });

  test("never under-counted: no earlier total known, or a total that started again, charges the whole total; no new usage is unknown spend", async () => {
    const { root, repo, store } = world();
    const { host, spawned, custody } = hostOf(store, root);
    try {
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("6"), repo, provider: "openrouter", modelId: "deepseek/deepseek-v4", prompt: "One" });
      expect(made.ok).toBe(true); if (!made.ok) return;
      // The first turn stops without usage: unknown spend at its reservation, and no total is recorded for the session.
      appendFileSync(spawned[0]!.logPath, `${started("sess-9")}\n${JSON.stringify({ type: "turn.completed" })}\n`);
      host.drainRunningTurnLogs(); custody.rows.clear(); host.reconcileRunningTurns();
      expect(charge(store, made.turn.id)).toMatchObject({ state: "unknown", session_in: null });
      store.handle.prepare("UPDATE direct_chat_spend SET acknowledged_at = ?, acknowledged_by = 'alex', settled_microusd = reserved_microusd WHERE turn_id = ?").run(T0.toISOString(), made.turn.id);
      const next = async (id: string, input: number, output: number) => {
        const sent = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex(id), prompt: `turn ${id}` });
        if (!sent.ok || !("turn" in sent)) throw new Error("not sent");
        appendFileSync(spawned.at(-1)!.logPath, `${started("sess-9")}\n${done(input, output)}\n`);
        host.drainRunningTurnLogs(); custody.rows.clear(); host.reconcileRunningTurns();
        return charge(store, sent.turn.id);
      };
      // No earlier total for the session: the whole running total.
      expect(await next("7", 5_000, 400)).toMatchObject({ resumed_session: "sess-9", tokens_in: 5_000, tokens_out: 400 });
      // A total below the last one started again: the whole total.
      expect(await next("8", 3_000, 100)).toMatchObject({ tokens_in: 3_000, tokens_out: 100 });
      // The same total again: nothing new reported, so unknown spend (it holds the key), never $0.
      expect(await next("9", 3_000, 100)).toMatchObject({ state: "unknown" });
    } finally { host.close(); store.close(); }
  });

  test("one hold per key, shared with the lead: a chat's unknown charge holds the lead, a lead's holds the chat, and holds follow the key when it's adopted", async () => {
    const { root, repo, store } = world();
    const OTHER = "sk-or-v1-chat-other-111111111111111111111";
    let key = KEY;
    const { host, spawned, custody } = hostOf(store, root, () => key);
    const lead = (k: string) => store.openChatTurn({ approver: "alex", credentialKey: openRouterCredentialKey(k), provider: "openrouter-api", model: "deepseek/deepseek-v4", reservedMicrousd: 1, dailyTurns: 50, weeklyCeilingMicrousd: 10_000_000, deadlineMs: 60_000 }, T0);
    const leadHold = (k: string) => Number(store.handle.prepare(`INSERT INTO chat_turn (approver, credential_key, provider, model, state, created_at, reserved_microusd, unknown_spend, failure_reason)
      VALUES ('bea', ?, 'openrouter-api', 'openai/gpt-6', 'failed', ?, 500000, 1, 'unknown-spend')`).run(openRouterCredentialKey(k), T0.toISOString()).lastInsertRowid);
    try {
      // A chat on KEY stops without usage: unknown spend, on KEY's identity.
      const made = await host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("a"), repo, provider: "openrouter", modelId: "deepseek/deepseek-v4", prompt: "One" });
      expect(made.ok).toBe(true); if (!made.ok) return;
      appendFileSync(spawned[0]!.logPath, `${JSON.stringify({ type: "turn.completed" })}\n`);
      host.drainRunningTurnLogs(); custody.rows.clear(); host.reconcileRunningTurns();
      expect(charge(store, made.turn.id)).toMatchObject({ state: "unknown", credential_key: openRouterCredentialKey(KEY) });
      // The lead on the same key is held; on another key it isn't.
      expect(lead(KEY)).toEqual({ ok: false, reason: "latched" });
      const free = lead(OTHER);
      expect(free.ok).toBe(true);
      if (free.ok) store.handle.prepare("UPDATE chat_turn SET state = 'answered' WHERE id = ?").run(free.id);
      // The other way: a lead turn's unknown cost on OTHER holds a chat on OTHER, and Direct Chat on KEY is held by its own.
      leadHold(OTHER);
      key = OTHER;
      const held = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("b"), prompt: "Two" });
      expect(held).toMatchObject({ ok: false, error: expect.stringMatching(/ended before Toolroll could see what it cost/) });
      key = KEY;
      expect(await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("c"), prompt: "Three" })).toMatchObject({ ok: false });
    } finally { host.close(); }

    // The lead's old key file holds a different key: the fold keeps the stored one and moves holds there, both kinds.
    const home = mkTempDir(dirs, "dc-or-home-"), configDir = mkTempDir(dirs, "dc-or-config-");
    const STORED = "sk-or-v1-chat-stored-22222222222222222222";
    saveOpenRouterKey(STORED, home);
    writeFileSync(join(configDir, "chat-key-openrouter-api"), `${KEY}\n`, { mode: 0o600 });
    adoptLeadOpenRouterKey(store, { configDir, home, env: {} });
    const moved = store.handle.prepare("SELECT credential_key FROM direct_chat_spend WHERE state = 'unknown'").all().map(row => row["credential_key"]);
    expect(moved).toEqual([openRouterCredentialKey(STORED)]);
    expect(lead(STORED)).toEqual({ ok: false, reason: "latched" });
    const after = hostOf(store, root, () => STORED);
    try {
      const chat = await after.host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex("d"), repo, provider: "openrouter", modelId: "deepseek/deepseek-v4", prompt: "Four" });
      expect(chat).toMatchObject({ ok: false, error: expect.stringMatching(/ended before Toolroll could see what it cost/) });
    } finally { after.host.close(); store.close(); }
  });
});
