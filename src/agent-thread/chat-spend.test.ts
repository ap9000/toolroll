/** Direct Chat spend (chat-spend.ts): the billing decision per turn; admission before spawn (budgets, caps,
 * untrusted agents), with the charge written with the turn or not at all; exactly-once settlement across log
 * replay and restart; stop/crash/launch-failure accounting; the spend ledger and Spend page reading chat; and two
 * stores racing for the last of a budget. Paid Direct Chat doesn't exist yet, so the host is driven through its
 * billing-source seam with fake agents, as the other host tests do. */
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakePid } from "../../test/fake-pid.js";
import { setAuthMode } from "../keys.js";
import { spendItems, monthOf } from "../spend.js";
import { spendRows } from "../spend-report.js";
import { openStore, type Store } from "../store.js";
import { FakeCustody, cleanTempDirs, makeGitRepo, mkTempDir } from "./_test-kit.js";
import { admitDirectChatTurn, directChatAuthModeOf, directChatBillingOf, directChatCapArgs, directChatLaunchModel, directChatLaunchSource, type DirectChatSource } from "./chat-spend.js";
import { DirectChatHost } from "./direct-host.js";

const T0 = new Date("2026-12-02T12:00:00.000Z");
const MONTH = monthOf(T0);
const hex = (c: string) => c.repeat(32);

const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); cleanTempDirs(dirs); });

/** A store with catalogue prices for Claude and Codex (dollars per million tokens). */
function world(prefix = "dc-spend-") {
  const root = mkTempDir(dirs, prefix), repo = makeGitRepo(root), file = join(root, "state.db"), store = openStore(file);
  const seen = store.handle.prepare("INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, 0, 1, ?, ?, ?)");
  const at = "2026-11-01T00:00:00.000Z";
  seen.run("claude", "claude-sonnet-5-5", "Claude Sonnet 5.5", 3, 15, at, at, at);
  seen.run("codex", "gpt-6-astra", "GPT-6 Astra", 10, 50, at, at, at);
  return { root, repo, file, store };
}

/** A host whose fake agents write nothing until the test appends to their log; `source` says how its turns bill. */
function hostOf(store: Store, root: string, source: (provider: string) => DirectChatSource, custody = new FakeCustody(), stateRoot = join(root, "state")) {
  const spawned: { args: string[]; logPath: string }[] = [];
  let pid = 400 + spawned.length;
  const host = new DirectChatHost(store, { testOnlyInProcessLaunch: true,
    stateRoot, custody, bootId: () => "boot-1", locateBinary: () => "/fake/agent", now: () => T0,
    billingSource: thread => source(thread.provider),
    spawnTurn: input => {
      spawned.push({ args: input.args, logPath: input.logPath });
      mkdirSync(dirname(input.logPath), { recursive: true }); writeFileSync(input.logPath, "", { mode: 0o600 });
      const id = fakePid(pid++); custody.add(id, id, `s-${id}`); return { pid: id, pgid: id, startIdentity: `s-${id}` };
    },
  });
  return { host, spawned, custody };
}

const charge = (store: Store, turn: string) => store.handle.prepare("SELECT * FROM direct_chat_spend WHERE turn_id = ?").get(turn) as Record<string, unknown> | undefined;
const charges = (store: Store) => Number(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_spend").get()!["n"]);
const chatItems = (store: Store) => spendItems(store.handle, MONTH.from, MONTH.to).filter(item => item.kind === "chat");
const claudeResult = (costUsd: number) => JSON.stringify({ type: "result", subtype: "success", result: "Done.", total_cost_usd: costUsd, usage: { input_tokens: 1000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 200 } });
const codexDone = (input: number, output: number) => JSON.stringify({ type: "turn.completed", usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } });
const start = (host: DirectChatHost, repo: string, provider: "claude" | "codex" | "pi", modelId: string, id: string) =>
  host.createThread({ owner: "alex", localGeneration: 1, accountGeneration: 1, requestId: hex(id), repo, provider, modelId, prompt: "Fix the header" });

describe("the billing decision for one turn", () => {
  test("subscription, priced (pinned catalogue or ceiling price, cap or none) and untrusted, by agent, model and source", () => {
    const { store } = world();
    try {
      for (const agent of ["claude", "codex", "gemini"]) expect(directChatBillingOf(store, { agent, model: "m", source: "subscription" })).toEqual({ kind: "subscription" });
      // An agent's own sign-in (Pi, ACP agents) is untrusted unless Toolroll's own declaration says plan; a "subscription"
      // claimed for an agent with no plan Toolroll knows, or a key on an agent that takes none, is untrusted too.
      expect(directChatBillingOf(store, { agent: "pi", model: "m", source: "agent-login" })).toEqual({ kind: "untrusted", agent: "pi", model: "m" });
      expect(directChatBillingOf(store, { agent: "opencode", model: "m", source: "agent-login", declared: "metered" }).kind).toBe("untrusted");
      expect(directChatBillingOf(store, { agent: "opencode", model: "m", source: "agent-login", declared: "plan" })).toEqual({ kind: "subscription" });
      expect(directChatBillingOf(store, { agent: "opencode", model: "m", source: "subscription" }).kind).toBe("untrusted");
      expect(directChatBillingOf(store, { agent: "pi", model: "m", source: "api-key" }).kind).toBe("untrusted");
      expect(directChatBillingOf(store, { agent: "claude", model: "sonnet", source: "api-key" })).toEqual({
        kind: "priced", source: "api-key", agent: "claude", model: "sonnet", ledgerProvider: "claude", price: { inputUsd: 3, outputUsd: 15, basis: "catalog" }, reportsCost: true, nativeCap: true,
      });
      // A model the catalogue doesn't list is priced at the provider's highest listed price, never as free.
      expect(directChatBillingOf(store, { agent: "codex", model: "gpt-unknown", source: "api-key" })).toMatchObject({ ledgerProvider: "codex", price: { inputUsd: 10, outputUsd: 50, basis: "ceiling" }, reportsCost: false, nativeCap: false });
      // OpenRouter runs on the Codex harness: its own catalogue, its reported cost, no cap.
      expect(directChatBillingOf(store, { agent: "codex", model: "openai/gpt-6", source: "openrouter" })).toMatchObject({ ledgerProvider: "openrouter", price: null, reportsCost: true, nativeCap: false });
    } finally { store.close(); }
  });

  test("auth modes are read as builders read them; today's launches bill their own logins; a cap rides only Claude", () => {
    const home = mkTempDir(dirs, "dc-home-");
    expect(directChatAuthModeOf("claude", home)).toEqual({ ok: true, source: "subscription" });
    setAuthMode("claude", "api-key", home);
    setAuthMode("codex", "api-key", home);
    expect(directChatAuthModeOf("claude", home)).toEqual({ ok: true, source: "api-key" });
    expect(directChatAuthModeOf("codex", home)).toEqual({ ok: true, source: "api-key" });
    expect(directChatAuthModeOf("gemini", home)).toEqual({ ok: true, source: "subscription" });
    expect(directChatAuthModeOf("openrouter", home)).toEqual({ ok: true, source: "openrouter" });
    expect(directChatAuthModeOf("pi", home)).toEqual({ ok: true, source: "agent-login" });
    expect(["claude", "codex", "gemini", "pi", "opencode", "openrouter"].map(directChatLaunchSource)).toEqual(["subscription", "subscription", "subscription", "agent-login", "agent-login", "openrouter"]);
    expect(directChatCapArgs("claude", ["-p", "--", "hi"], 1_500_000)).toEqual(["-p", "--max-budget-usd", "1.500000", "--", "hi"]);
    expect(directChatCapArgs("codex", ["exec", "--", "hi"], 1_500_000)).toBeNull();
    expect(directChatCapArgs("codex", ["exec"], null)).toEqual(["exec"]);
  });
});

describe("Direct Chat through the host", () => {
  // Pi chats start only with a sign-in in Pi's own folder (agent-detect.ts, direct-host.ts): this file's HOME is its own.
  beforeEach(() => {
    const piDir = join(process.env["HOME"]!, ".pi", "agent");
    mkdirSync(piDir, { recursive: true });
    // An API-key sign-in: what Pi's chats cost isn't known (untrusted), as these tests need.
    writeFileSync(join(piDir, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-ant-synthetic" } }), { mode: 0o600 });
    writeFileSync(join(piDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4" }));
  });
  test("a subscription turn is untouched: no charge, nothing in the ledger", async () => {
    const { root, repo, store } = world();
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1, hardStop: true }, "alex", T0);
    const { host, spawned } = hostOf(store, root, provider => directChatLaunchSource(provider));
    try {
      const made = await start(host, repo, "claude", "sonnet", "1");
      expect(made.ok).toBe(true); if (!made.ok) return;
      appendFileSync(spawned[0]!.logPath, `${claudeResult(0.5)}\n`);
      host.drainRunningTurnLogs();
      expect(host.getThread("alex", made.thread.id)!.turns[0]!.status).toBe("completed");
      expect(spawned[0]!.args).not.toContain("--max-budget-usd");
      expect(charges(store)).toBe(0);
      expect(chatItems(store)).toEqual([]);
    } finally { host.close(); store.close(); }
  });

  test("a priced turn reserves before it starts, carries its cap, settles once from its usage, and the ledger and Spend page count it", async () => {
    const { root, repo, file, store } = world();
    store.setBudget({ scope: "person", key: "alex", limitMicrousd: 10_000_000, hardStop: true }, "alex", T0);
    store.setSpendDefaults({ buildPerRunMicrousd: 3_000_000 }, "alex", T0);
    const { host, spawned, custody } = hostOf(store, root, () => "api-key");
    const made = await start(host, repo, "claude", "sonnet", "2");
    expect(made.ok).toBe(true); if (!made.ok) return;
    const turn = made.turn.id;
    // The cap is the smaller of the per-run backstop and what's left of the budget; it rides the launch.
    expect(charge(store, turn)).toMatchObject({ state: "reserved", trust: "priced", source: "api-key", ledger_provider: "claude", person: "alex", repo, model: "sonnet",
      price_basis: "catalog", price_in_usd: 3, price_out_usd: 15, cap_microusd: 3_000_000, reserved_microusd: 3_000_000 });
    expect(spawned[0]!.args).toEqual(expect.arrayContaining(["--max-budget-usd", "3.000000"]));
    expect(chatItems(store)).toMatchObject([{ microusd: 3_000_000, source: "estimated", project: repo, person: "alex", provider: "claude" }]);
    // The host stops before reading the result line (a crash); the next host reads it and settles once.
    appendFileSync(spawned[0]!.logPath, `${claudeResult(0.42)}\n`);
    host.close(); store.close();
    const storeB = openStore(file), hostB = hostOf(storeB, root, () => "api-key", custody).host;
    try {
      hostB.reconcileRunningTurns();
      expect(charge(storeB, turn)).toMatchObject({ state: "settled", cost_basis: "reported", settled_microusd: 420_000, tokens_in: 1000, tokens_out: 200 });
      // A replay of the whole log (its offset rewound, the turn running again) and another restart change nothing.
      storeB.handle.prepare("UPDATE direct_chat_turn SET byte_offset = 0, status = 'running', finished_at = NULL WHERE id = ?").run(turn);
      hostB.drainRunningTurnLogs();
      const hostC = hostOf(storeB, root, () => "api-key", custody).host;
      hostC.reconcileRunningTurns(); hostC.close();
      expect(charge(storeB, turn)).toMatchObject({ state: "settled", settled_microusd: 420_000 });
      expect(chatItems(storeB)).toMatchObject([{ microusd: 420_000, source: "reported", authMode: "api-key" }]);
      expect(storeB.monthSpend(T0).budgets[0]).toMatchObject({ scope: "person", key: "alex", spentMicrousd: 420_000 });
      expect(spendRows(storeB.handle, MONTH.from, MONTH.to).filter(row => row.ref.startsWith("direct_chat_spend:"))).toMatchObject([
        { ref: `direct_chat_spend:${turn}`, source: "chat", role: "chat", billing: "api-key", amount: { kind: "api", microusd: 420_000 }, charge: { microusd: 420_000, basis: "reported" } },
      ]);
      expect(() => storeB.handle.prepare("UPDATE direct_chat_spend SET settled_microusd = 1 WHERE turn_id = ?").run(turn)).toThrow(/settles once/);
    } finally { hostB.close(); storeB.close(); }
  });

  test.each([{ total_cost_usd: 3.5 }, { usage: { input_tokens: 100 } }])("an interrupted session keeps its highest reading for the next turn (%j)", async failure => {
    const { root, repo, store } = world();
    const { host, spawned, custody } = hostOf(store, root, () => "api-key");
    try {
      const made = await start(host, repo, "codex", "gpt-6-astra", "a");
      if (!made.ok) throw new Error("not sent");
      const finish = (...lines: string[]) => {
        appendFileSync(spawned.at(-1)!.logPath, [...lines, ""].join("\n"));
        host.drainRunningTurnLogs(); custody.rows.clear(); host.reconcileRunningTurns();
      };
      const send = async (id: string) => {
        const sent = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex(id), prompt: id });
        if (!sent.ok || !("turn" in sent)) throw new Error("not sent");
        return sent.turn.id;
      };
      finish(JSON.stringify({ type: "thread.started", thread_id: "sess-1" }), codexDone(200_000, 2_000));
      const second = await send("b");
      appendFileSync(spawned.at(-1)!.logPath, JSON.stringify({ type: "turn.usage", usage: { input_tokens: 300_000, output_tokens: 3_000 } }) + "\n");
      if ("usage" in failure) host.drainRunningTurnLogs();
      finish(JSON.stringify({ type: "turn.failed", ...failure }));
      expect.soft(charge(store, second)).toMatchObject({ session_in: 300_000, session_out: 3_000 });
      const third = await send("c");
      finish(codexDone(305_000, 3_000));
      expect(charge(store, third)).toMatchObject({ tokens_in: 5_000, tokens_out: 0, settled_microusd: 50_000 });
    } finally { host.close(); store.close(); }
  });

  test("an estimate uses the prices pinned at admission, not today's", async () => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root, () => "api-key");
    try {
      const made = await start(host, repo, "codex", "gpt-6-astra", "3");
      expect(made.ok).toBe(true); if (!made.ok) return;
      store.handle.prepare("UPDATE model_seen SET input_usd = 1000 WHERE id = 'gpt-6-astra'").run();
      appendFileSync(spawned[0]!.logPath, `${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10_000, output_tokens: 2_000, cost: 0.01 } })}\n`);
      host.drainRunningTurnLogs();
      expect(charge(store, made.turn.id)).toMatchObject({ state: "settled", cost_basis: "estimated", settled_microusd: 10_000 * 10 + 2_000 * 50, cap_microusd: null, reserved_microusd: 2_000_000 });
      expect(spendRows(store.handle, MONTH.from, MONTH.to)[0]?.amount?.kind).not.toBe("api");
    } finally { host.close(); store.close(); }
  });

  test.each([
    ["a used-up budget", (s: Store) => {
      s.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "alex", T0);
      s.handle.prepare("INSERT INTO side_spend (kind, repo, provider, model, cost_usd, billing, at) VALUES ('draft', NULL, 'claude', 'sonnet', 1.0, 'api-key', ?)").run(T0.toISOString());
    }, "claude", "api-key", /budget is used up for 2026-12\. Raise it in Settings → Spend\./],
    ["a budget with no prices", (s: Store, repo: string) => { s.handle.prepare("DELETE FROM model_seen WHERE source = 'codex'").run(); s.setBudget({ scope: "project", key: repo, limitMicrousd: 9_000_000, hardStop: true }, "alex", T0); }, "codex", "api-key", /no prices for Codex yet.*Settings → Models/],
    ["a per-run cap Codex can't hold", (s: Store) => s.setSpendDefaults({ buildPerRunMicrousd: 1_000_000 }, "alex", T0), "codex", "api-key", /can't hold the per-run spending cap/],
    ["an untrusted agent under a budget", (s: Store) => s.setBudget({ scope: "person", key: "alex", limitMicrousd: 50_000_000, hardStop: true }, "alex", T0), "pi", "agent-login", /Pi doesn't report what its chats cost, and alex's budget covers this chat/],
    ["an untrusted agent under a per-run cap", (s: Store) => s.setSpendDefaults({ buildPerRunMicrousd: 1_000_000 }, "alex", T0), "pi", "agent-login", /Pi can't hold a per-run spending cap/],
  ] as const)("refused plainly before anything starts: %s", async (_name, arrange, provider, source, words) => {
    const { root, repo, store } = world();
    arrange(store, repo);
    const { host, spawned } = hostOf(store, root, () => source);
    try {
      const made = await start(host, repo, provider, provider === "codex" ? "gpt-6-astra" : "anthropic/claude-sonnet-4", "4");
      expect(made.ok).toBe(false); if (made.ok) return;
      expect(made.status).toBe(409);
      expect(made.error).toMatch(words);
      expect(spawned).toEqual([]);
      expect(charges(store)).toBe(0);
      // Nothing is left behind, so a retry starts clean.
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_thread").get()!["n"]).toBe(0);
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM direct_chat_turn").get()!["n"]).toBe(0);
    } finally { host.close(); store.close(); }
  });

  test("Pi chat is classed as Pi builds are: on its plan's OAuth sign-in it chats under a budget; on an API key it is refused", () => {
    const { repo, store } = world();
    const home = mkTempDir(dirs, "dc-pi-home-");
    const signIn = (entry: Record<string, unknown>) => { mkdirSync(join(home, ".pi", "agent"), { recursive: true }); writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: entry })); };
    try {
      store.setBudget({ scope: "person", key: "alex", limitMicrousd: 50_000_000, hardStop: true }, "alex", T0);
      const admit = (model: string, id: string) => admitDirectChatTurn(store, { turnId: hex(id), threadId: hex("f"), person: "alex", repo, now: T0,
        billing: directChatBillingOf(store, { agent: "pi", model, source: "agent-login", home }) }, () => undefined);
      signIn({ type: "oauth", access: "a", refresh: "r", expires: 1 });
      expect(directChatBillingOf(store, { agent: "pi", model: "anthropic/claude-sonnet-4-5", source: "agent-login", home })).toEqual({ kind: "subscription" });
      expect(admit("anthropic/claude-sonnet-4-5", "1")).toEqual({ ok: true, charge: null });
      // Its "default" is the model its own settings name; one with no provider it can't tell is untrusted.
      writeFileSync(join(home, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" }));
      expect(directChatBillingOf(store, { agent: "pi", model: "default", source: "agent-login", home }).kind).toBe("subscription");
      // …and the launch is pinned to that same model, so a project's .pi settings can't run another provider than the
      // one billing judged (the host launches and bills with directChatLaunchModel's one value).
      expect(directChatLaunchModel("pi", "default", home)).toBe("anthropic/claude-sonnet-4-5");
      expect(directChatLaunchModel("claude", "default", home)).toBe("default");
      expect(directChatBillingOf(store, { agent: "pi", model: "sonnet", source: "agent-login", home }).kind).toBe("untrusted");
      // A plan sign-in for another provider pays for nothing here.
      expect(directChatBillingOf(store, { agent: "pi", model: "openai/gpt-5", source: "agent-login", home }).kind).toBe("untrusted");
      writeFileSync(join(home, ".pi", "agent", "settings.json"), "{}");
      expect(directChatLaunchModel("pi", "default", home)).toBe("default");
      expect(directChatBillingOf(store, { agent: "pi", model: "default", source: "agent-login", home }).kind).toBe("untrusted");
      signIn({ type: "api_key", key: "k" });
      expect(directChatBillingOf(store, { agent: "pi", model: "anthropic/claude-sonnet-4-5", source: "agent-login", home }).kind).toBe("untrusted");
      expect(admit("anthropic/claude-sonnet-4-5", "2")).toMatchObject({ ok: false, reason: "untrusted-budget" });
    } finally { store.close(); }
  });

  test("a Pi chat is billed and launched from one read of its model and sign-in; a sign-in changed before its spawn doesn't start", async () => {
    const { root, repo, store } = world();
    const home = mkTempDir(dirs, "dc-pi-pin-");
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", "");
    const agentDir = join(home, ".pi", "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" }));
    const signIn = (entry: Record<string, unknown>) => writeFileSync(join(agentDir, "auth.json"), JSON.stringify({ anthropic: entry }));
    signIn({ type: "oauth", access: "a", refresh: "r", expires: 1 });
    store.setBudget({ scope: "person", key: "alex", limitMicrousd: 50_000_000, hardStop: true }, "alex", T0);
    let swap: (() => void) | null = null;
    // The swap runs after the turn's model and sign-in were read and before it is admitted and spawned.
    const { host, spawned } = hostOf(store, root, provider => { swap?.(); return directChatLaunchSource(provider); });
    try {
      const made = await start(host, repo, "pi", "default", "6");
      if (!made.ok) throw new Error(made.error);
      // On its plan: under the hard budget, no charge, and launched on the model it was billed as.
      expect(charge(store, made.turn.id)).toBeUndefined();
      expect(spawned[0]!.args).toEqual(expect.arrayContaining(["--model", "anthropic/claude-sonnet-4-5"]));
      host.drainRunningTurnLogs();
      appendFileSync(spawned[0]!.logPath, `${JSON.stringify({ type: "agent_end", messages: [] })}\n`);
      host.drainRunningTurnLogs();
      // The sign-in becomes a key between the read and the spawn: billed as the plan it was read as, it doesn't start.
      swap = () => signIn({ type: "api_key", key: "sk-swapped" });
      const changed = await host.sendMessage({ owner: "alex", threadId: made.thread.id, requestId: hex("7"), prompt: "Again" });
      expect(changed).toMatchObject({ ok: false, error: expect.stringMatching(/Pi's sign-in changed while this chat was starting/) });
      expect(spawned).toHaveLength(1);
      expect(charges(store)).toBe(0);
    } finally { host.close(); store.close(); }
  });

  test("an untrusted agent with no budget or cap runs, and its usage is never priced", async () => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root, provider => directChatLaunchSource(provider));
    try {
      const made = await start(host, repo, "pi", "default", "5");
      expect(made.ok).toBe(true); if (!made.ok) return;
      expect(charge(store, made.turn.id)).toMatchObject({ trust: "untrusted", source: "agent-login", reserved_microusd: 0, price_basis: "none" });
      appendFileSync(spawned[0]!.logPath, `${JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", content: [{ type: "text", text: "ok" }], usage: { input: 900, output: 90, cost: { total: 7 } } }] })}\n`);
      host.drainRunningTurnLogs();
      expect(host.getThread("alex", made.thread.id)!.turns[0]!.status).toBe("completed");
      expect(charge(store, made.turn.id)).toMatchObject({ state: "settled", cost_basis: "unpriced", settled_microusd: null, tokens_in: null, tokens_out: null });
      expect(chatItems(store)).toMatchObject([{ microusd: null, source: "unpriced", provider: "pi", authMode: "agent-login" }]);
    } finally { host.close(); store.close(); }
  });

  test.each([true, false])("partial usage survives interruption and stops at the admitted room under a hard budget (%s)", async hardStop => {
    const { root, repo, store } = world();
    const { host, spawned, custody } = hostOf(store, root, () => "api-key");
    try {
      store.setBudget({ scope: "person", key: "alex", limitMicrousd: 3_000_000, hardStop }, "alex", T0);
      const made = await start(host, repo, "codex", "gpt-6-astra", "e");
      if (!made.ok) throw Error(made.error);
      const emit = (input_tokens: number) => {
        appendFileSync(spawned[0]!.logPath, JSON.stringify({ type: "turn.usage", usage: { input_tokens, output_tokens: 1000 } }) + "\n");
        host.drainRunningTurnLogs();
      };
      emit(100_000);
      expect(custody.signaled).toHaveLength(0);
      emit(400_000);
      expect.soft(custody.signaled.length).toBe(hardStop ? 1 : 0);
      if (!hardStop) host.stopThread("alex", made.thread.id);
      host.reconcileRunningTurns();
      expect(chatItems(store)).toMatchObject([{ microusd: 4_050_000, source: "estimated" }]);
      expect(spendRows(store.handle, MONTH.from, MONTH.to)).toMatchObject([{ charge: { microusd: 4_050_000, basis: "estimated" } }]);
    } finally { host.close(); store.close(); }
  });

  test("a stopped turn counts at its reservation without blocking the next chat", async () => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root, () => "api-key");
    try {
      const made = await start(host, repo, "codex", "gpt-6-astra", "6");
      expect(made.ok).toBe(true); if (!made.ok) return;
      expect(host.stopThread("alex", made.thread.id).ok).toBe(true);
      expect(charge(store, made.turn.id)).toMatchObject({ state: "unknown", settled_microusd: null, end_detail: "Stopped before the agent said what it used." });
      expect(chatItems(store)).toMatchObject([{ microusd: 2_000_000, source: "estimated" }]);
      expect((await start(host, repo, "codex", "gpt-6-astra", "7")).ok).toBe(true);
      expect(spawned).toHaveLength(2);
      expect(charge(store, made.turn.id)).toMatchObject({ state: "unknown", acknowledged_by: null, settled_microusd: null });
    } finally { host.close(); store.close(); }
  });

  test.each([
    ["after restart", 2, "stopped", 1000, 2_000_000],
    ["before reading either round", 2, "stopped", 1000, 2_000_000],
    ["usage without text", 2, "stopped", 200_000, 3_100_000],
    ["error without a bill", 2, "stopped", 200_000, 3_100_000],
    ["stop before streaming", 2, "stopped", 0, 2_000_000],
    ["quiet exit", 2, "completed", 0, 2_000_000],
    ["crash", 2, "interrupted", 200_000, 3_100_000],
    ["restart after exit", 2, "interrupted", 200_000, 3_100_000],
    ["first round crash", 1, "interrupted", 200_000, 3_000_000],
    ["first round stop", 1, "stopped", 200_000, 3_000_000],
    ["first round failure", 1, "failed", 1000, 2_000_000],
  ] as const)("Claude keeps the reservation or higher usage without a final bill (%s)", async (when, round, status, output_tokens, spent) => {
    const { root, repo, store, file } = world();
    const { host, spawned, custody } = hostOf(store, root, () => "api-key");
    const owner = "owner", limitMicrousd = 2_000_000;
    store.setBudget({ scope: "person", key: owner, limitMicrousd, hardStop: true }, owner, T0);
    const made = await host.createThread({ owner, localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo,
      provider: "claude", modelId: "sonnet", prompt: "Review the totals" });
    if (!made.ok) throw Error(made.error);
    const threadId = made.thread.id, log = spawned[0]!.logPath;
    const emit = (frame: object) => appendFileSync(log, JSON.stringify(frame) + "\n");
    if (round === 2) {
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "check" }] });
      // Repricing this already billed cache read at the input rate would add $3.
      emit({ type: "result", result: "Checking.", total_cost_usd: 0.1, usage: { input_tokens: 1000, cache_read_input_tokens: 1_000_000 } });
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    }
    if (output_tokens && when !== "usage without text") emit({ type: "stream_event", event: { type: "message_start" } });
    const usage = { type: "assistant", message: { usage: { output_tokens } } };
    if (when === "restart after exit") emit(usage);
    if (when !== "before reading either round") host.drainRunningTurnLogs();
    if (when === "restart after exit") {
      custody.kill(made.turn.pid!);
      store.handle.prepare("UPDATE direct_chat_turn SET status='interrupted', finished_at=? WHERE id=?").run(T0.toISOString(), made.turn.id);
    }
    host.close(); store.close();
    if (output_tokens && when !== "restart after exit") emit(usage);
    const next = openStore(file), recovered = hostOf(next, root, () => "api-key", custody).host;
    try {
      if (when !== "before reading either round") recovered.reconcileRunningTurns();
      if (when === "error without a bill" || status === "failed") emit({ type: "result", is_error: true, result: "Interrupted" });
      if (status === "stopped") expect(recovered.stopThread(owner, threadId)).toMatchObject({ stopped: true });
      else {
        custody.kill(made.turn.pid!);
        recovered.reconcileRunningTurns();
      }
      expect(recovered.getThread(owner, threadId)?.turns[0]?.status).toBe(status);
      expect(next.monthSpend(T0).budgets[0]?.spentMicrousd).toBe(spent);
      expect(charge(next, made.turn.id)).toMatchObject(spent > limitMicrousd ? { state: "settled", cost_basis: "estimated" } : { state: "unknown" });
      expect(await recovered.sendMessage({ owner, threadId, requestId: hex("2"), prompt: "Continue" }))
        .toMatchObject({ ok: false, error: expect.stringContaining("budget is used up") });
    } finally { recovered.close(); next.close(); }
  });

  test.each([
    ["fails", { is_error: true, result: "Interrupted" }, 1000, 2_000_000],
    ["finishes", { result: "Done." }, 1000, 2_000_000],
    ["reports empty usage", { is_error: true, usage: {} }, 200_000, 3_100_000],
  ] as const)("a later Claude round that %s without a bill keeps the reservation or higher usage, though nobody pressed Stop", async (_how, end, output_tokens, spent) => {
    const { root, repo, store } = world();
    const { host, spawned } = hostOf(store, root, () => "api-key");
    const owner = "owner";
    store.setBudget({ scope: "person", key: owner, limitMicrousd: 2_000_000, hardStop: true }, owner, T0);
    try {
      const made = await host.createThread({ owner, localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo,
        provider: "claude", modelId: "sonnet", prompt: "Review the totals" });
      if (!made.ok) throw Error(made.error);
      const emit = (frame: object) => appendFileSync(spawned[0]!.logPath, JSON.stringify(frame) + "\n");
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "check" }] });
      emit({ type: "result", result: "Checking.", total_cost_usd: 0.1, usage: { input_tokens: 1000 } });
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
      emit({ type: "stream_event", event: { type: "message_start" } });
      emit({ type: "assistant", message: { usage: { output_tokens } } });
      emit({ type: "result", ...end });
      host.drainRunningTurnLogs();
      expect(store.monthSpend(T0).budgets[0]?.spentMicrousd).toBe(spent);
      expect(charge(store, made.turn.id)).toMatchObject(spent > 2_000_000 ? { cost_basis: "estimated" } : { state: "unknown" });
    } finally { host.close(); store.close(); }
  });

  test.each(["partial", "background", "switch", "no session", "result"] as const)("Claude reconnects at the saved message boundary without repeating work (%s)", async ending => {
    const { root, repo, store, file } = world();
    const { host, spawned, custody } = hostOf(store, root, () => "api-key");
    const request = { owner: "owner", localGeneration: 1, accountGeneration: 1, requestId: hex("1"), repo, provider: "claude" as const, modelId: "sonnet", prompt: "Update the header" };
    const made = await host.createThread(request);
    if (!made.ok) throw Error(made.error);
    const log = spawned[0]!.logPath, threadId = made.thread.id;
    const emit = (frame: object) => appendFileSync(log, JSON.stringify(frame) + "\n");
    if (ending !== "no session") emit({ type: "system", subtype: "init", session_id: "saved-session" });
    if (ending === "partial") {
      store.handle.exec("CREATE TEMP TRIGGER cut_session BEFORE UPDATE OF provider_session_id ON direct_chat_thread BEGIN SELECT RAISE(ABORT, 'session write lost'); END");
      expect(() => host.drainRunningTurnLogs()).toThrow(/session write lost/);
      expect(store.handle.prepare("SELECT byte_offset FROM direct_chat_turn WHERE id=?").get(made.turn.id)?.["byte_offset"]).toBe(0);
      store.handle.exec("DROP TRIGGER cut_session");
    }
    emit({ type: "assistant", message: { content: [{ type: "text", text: "Editing." }, { type: "tool_use", id: "edit", name: "Edit" }] } });
    emit({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "edit" }] } });
    if (ending === "background") {
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "check" }] });
      emit({ type: "result", result: "Checking.", total_cost_usd: 0.1 });
      emit({ type: "system", subtype: "background_tasks_changed", tasks: [] });
    }
    emit({ type: "stream_event", event: { type: "message_start" } });
    host.drainRunningTurnLogs();
    host.close(); store.close();
    emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Header updated." } } });
    const next = openStore(file), recovered = hostOf(next, root, () => "api-key", custody);
    try {
      recovered.host.reconcileRunningTurns();
      const detail = () => recovered.host.getThread(request.owner, threadId)!;
      expect(detail().turns[0]?.assistantText).toBe(ending === "background" ? "Checking.\n\nHeader updated." : "Header updated.");
      expect(detail().running).toBe(true);
      if (ending === "result") {
        // The process exits with more than two bounded log reads waiting, including the final bill.
        const line = " ".repeat(4 * 1024 * 1024) + "{}\n";
        appendFileSync(log, line.repeat(3) + claudeResult(0.42));
      } else {
        expect(await recovered.host.sendMessage({ owner: request.owner, threadId, requestId: hex("3"), prompt: "List the files", queueIfRunning: true })).toMatchObject({ queued: true });
        emit({ type: "assistant", message: { content: [{ type: "tool_use", id: "check", name: "Bash" }] } });
        appendFileSync(log, '{"type":"result",');
      }
      custody.kill(made.turn.pid!);
      for (let pass = 0; pass < 5 && detail().running; pass++) recovered.host.reconcileRunningTurns();
      await recovered.host.drainPendingCleanups();
      expect(await recovered.host.createThread(request)).toMatchObject({ ok: true, created: false, turn: { id: made.turn.id } });
      expect(recovered.spawned).toHaveLength(0);
      expect(charges(next)).toBe(1);
      const turn = detail().turns[0]!;
      expect(turn.tools[0]).toMatchObject({ id: "edit", status: "done" });
      if (ending === "result") {
        expect(turn).toMatchObject({ status: "completed", assistantText: "Done." });
        expect(charge(next, turn.id)).toMatchObject({ state: "settled", settled_microusd: 420_000 });
      } else {
        expect(turn).toMatchObject({ status: "interrupted", assistantText: expect.stringContaining("Header updated."), errorText: expect.stringMatching(/safely/) });
        expect(turn.tools[1]).toMatchObject({ id: "check", status: "error", detail: expect.stringContaining("unknown") });
        expect(detail().queuedFollowUp?.held).toBeTruthy();
        expect(charge(next, turn.id)).toMatchObject({ state: "unknown" });
        const queue = join(root, "state", "direct-chat", "queued-follow-ups.json"), pending = readFileSync(queue);
        if (ending === "switch") {
          expect(recovered.host.switchModel({ owner: request.owner, threadId, provider: "codex", modelId: "gpt-6-astra" })).toMatchObject({ ok: true, queued: false });
        }
        const sent = await recovered.host.sendMessage({ owner: request.owner, threadId, requestId: hex("2"), prompt: "Summarize the changes" });
        if (!sent.ok) throw Error(sent.error);
        expect(recovered.spawned).toHaveLength(1);
        const argv = recovered.spawned[0]!.args;
        if (ending === "no session" || ending === "switch") expect(argv).not.toContain("--resume");
        else expect(argv.slice(argv.indexOf("--resume"), argv.indexOf("--resume") + 2)).toEqual(["--resume", "saved-session"]);
        if (ending !== "switch") expect(argv.join(" ")).not.toContain(request.prompt);
        if (ending === "partial" || ending === "switch") {
          // Crash after the queued message launched, before either queue file caught up.
          recovered.host.close();
          writeFileSync(queue, pending);
          writeFileSync(join(dirname(queue), "carried-requests.json"), "{}");
          const again = hostOf(next, root, () => "api-key", custody);
          try {
            expect(again.host.getThread(request.owner, threadId)?.queuedFollowUp).toBeNull();
            expect(again.host.carriedRequests(threadId)).toEqual([[hex("3"), sent.turn.id]]);
            expect(await again.host.sendMessage({ owner: request.owner, threadId, requestId: hex("3"), prompt: "List the files" }))
              .toMatchObject({ created: false, turn: { id: sent.turn.id } });
            expect(charges(next)).toBe(2);
          } finally { again.host.close(); }
        }
      }
    } finally { recovered.host.close(); next.close(); }
  });

  test("a crash is unknown spend: an agent gone without its usage, and a turn ended while Toolroll was down", async () => {
    const { root, repo, file, store } = world();
    const { host, spawned, custody } = hostOf(store, root, () => "api-key");
    const first = await start(host, repo, "codex", "gpt-6-astra", "9");
    const second = await start(host, repo, "claude", "sonnet", "a");
    expect(first.ok && second.ok).toBe(true); if (!first.ok || !second.ok) return;
    // The first agent dies mid-turn: text, no terminal line, no usage.
    appendFileSync(spawned[0]!.logPath, `${JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "Half done" } })}\n`);
    custody.kill(Number(store.handle.prepare("SELECT pid FROM direct_chat_turn WHERE id = ?").get(first.turn.id)!["pid"]));
    host.reconcileRunningTurns();
    expect(charge(store, first.turn.id)).toMatchObject({ state: "unknown" });
    // The second turn's row was ended but Toolroll stopped before settling its charge.
    store.handle.prepare("UPDATE direct_chat_turn SET status = 'interrupted', finished_at = ? WHERE id = ?").run(T0.toISOString(), second.turn.id);
    host.close(); store.close();
    const storeB = openStore(file), hostB = hostOf(storeB, root, () => "api-key", custody).host;
    try {
      hostB.reconcileRunningTurns();
      expect(charge(storeB, second.turn.id)).toMatchObject({ state: "unknown", end_detail: "Toolroll stopped before this chat's usage was read." });
      expect(chatItems(storeB).map(item => item.microusd)).toEqual([2_000_000, 2_000_000]);
      expect(spendRows(storeB.handle, MONTH.from, MONTH.to).map(r => r.charge)).toEqual(Array(2).fill({ microusd: 2_000_000, basis: "estimated" }));
      storeB.setBudget({ scope: "installation", key: "", limitMicrousd: 4_000_000, hardStop: true }, "alex", T0);
      expect(await start(hostB, repo, "codex", "gpt-6-astra", "d")).toMatchObject({ ok: false, error: expect.stringContaining("budget is used up") });
    } finally { hostB.close(); storeB.close(); }
  });

  test("an agent that never started releases its charge", async () => {
    const { root, repo, store } = world();
    const host = new DirectChatHost(store, { testOnlyInProcessLaunch: true, stateRoot: join(root, "state"), custody: new FakeCustody(), bootId: () => "boot-1", locateBinary: () => "/fake/agent", now: () => T0,
      billingSource: () => "api-key", spawnTurn: () => { throw new Error("no such file"); } });
    try {
      const made = await start(host, repo, "codex", "gpt-6-astra", "b");
      expect(made.ok).toBe(false);
      expect(store.handle.prepare("SELECT state, end_detail FROM direct_chat_spend").all()).toEqual([{ state: "released", end_detail: "The agent didn't start." }]);
      expect(chatItems(store)).toEqual([]);
    } finally { host.close(); store.close(); }
  });
});

describe("two turns racing for the last of a budget", () => {
  test("fleet reservations survive a crash and count once across connections, until the real limits are reached", () => {
    const { file, store: a } = world();
    const b = openStore(file);
    try {
      a.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "alex", T0);
      const args = { provider: "anthropic-api" as const, credentialKey: "api", model: "m", approver: "alex",
        reservedMicrousd: 500_000, dailyTurns: 2, weeklyCeilingMicrousd: 1_000_000, deadlineMs: 1 };
      const later = new Date(T0.getTime() + 2);
      const first = a.openChatTurn(args, T0);
      if (!first.ok || !a.startChatTurn(first.id, T0).ok) throw Error("dispatch");
      expect(a.sweepStaleChatTurns(later)).toBe(1);
      expect(b.monthSpendCached(later).items).toMatchObject([{ source: "estimated", microusd: 500_000 }]);
      expect(spendRows(b.handle, MONTH.from, MONTH.to)).toMatchObject([{ amount: { kind: "unknown" }, charge: { microusd: 500_000, basis: "estimated" } }]);
      expect(b.openChatTurn({ ...args, dailyTurns: 1 }, later)).toMatchObject({ reason: "daily-cap" });
      expect(b.openChatTurn({ ...args, weeklyCeilingMicrousd: 500_000 }, later)).toMatchObject({ reason: "over-budget" });
      expect(b.openChatTurn({ ...args, credentialKey: "other", reservedMicrousd: 500_001 }, later)).toMatchObject({ reason: "monthly-budget" });
      expect(a.openChatTurn(args, later).ok).toBe(true);
      expect(b.openChatTurn({ ...args, approver: "bea", credentialKey: "other" }, later)).toMatchObject({ reason: "monthly-budget" });
      expect(b.chatWeeklySpendMicrousd("api", later)).toBe(1_000_000);
      expect(b.monthSpend(later).budgets[0]?.spentMicrousd).toBe(1_000_000);
    } finally { a.close(); b.close(); }
  });

  test("one is admitted and the other refused, though the loser's store read the month a moment before", () => {
    const { file, repo, store: a } = world();
    const b = openStore(file);
    try {
      a.setBudget({ scope: "installation", key: "", limitMicrousd: 500_000, hardStop: true }, "alex", T0);
      // b's gate has the month cached from before a's reservation.
      expect(b.budgetGate(T0)({ project: repo, person: "alex", subagent: null, agents: [{ provider: "codex", billing: "api-key" }] }).over).toBeNull();
      const billing = directChatBillingOf(a, { agent: "codex", model: "gpt-6-astra", source: "api-key" });
      const written: string[] = [];
      const turn = (s: Store, id: string) => admitDirectChatTurn(s, { turnId: hex(id), threadId: hex("e"), person: "alex", repo, billing, now: T0 }, () => { written.push(id); });
      const won = turn(a, "1");
      expect(won).toMatchObject({ ok: true, charge: { reservedMicrousd: 500_000, capMicrousd: null } });
      const lost = turn(b, "2");
      expect(lost).toMatchObject({ ok: false, reason: "budget" });
      expect(written).toEqual(["1"]);
      expect(charges(b)).toBe(1);
    } finally { a.close(); b.close(); }
  });
});

test("another host cannot admit a turn until the earlier reply's process custody settles", async () => {
  const { root, repo, file, store } = world();
  const { host, custody } = hostOf(store, root, () => "subscription");
  const other = openStore(file);
  try {
    const made = await start(host, repo, "codex", "gpt-6-astra", "1");
    if (!made.ok) throw new Error(made.error);
    // The production child handoff owns a custody row, independently of its conversational result.
    store.handle.prepare("INSERT INTO direct_chat_custody (turn_id) VALUES (?)").run(made.turn.id);
    store.handle.prepare("UPDATE direct_chat_turn SET status = 'completed', assistant_text = 'Done.' WHERE id = ?").run(made.turn.id);
    const write = vi.fn();
    const input = { turnId: hex("2"), threadId: made.thread.id, person: "alex", repo, now: T0, billing: { kind: "subscription" as const } };
    expect(admitDirectChatTurn(other, input, write)).toMatchObject({ ok: false, reason: "turn-running" });
    expect(write).not.toHaveBeenCalled();
    custody.kill(made.turn.pid!); host.reconcileRunningTurns();
    expect(admitDirectChatTurn(other, input, write)).toEqual({ ok: true, charge: null });
    expect(write).toHaveBeenCalledOnce();
  } finally { host.close(); other.close(); store.close(); }
});
