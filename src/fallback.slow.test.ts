/**
 * Fallback chains, end to end against real git and the real tick: an agent that runs out of its plan hands its task to
 * the next approved agent, and every way that could go wrong spends nothing. Only the agents are stubs, speaking the
 * exact terminal a real exhausted run produced (test/fixtures/fallback). docs/plans/fallback-chains.md.
 */
import { attemptFile } from "../test/build-checkout.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const login = vi.hoisted(() => ({ codex: "subscription" as "subscription" | "api-key" | null, claude: "subscription" as "subscription" | "api-key" | null, proxies: 0,
  read: [] as { omitEnv: readonly string[]; env: Record<string, string | undefined> }[] }));
vi.mock("./plan-login.js", async original => {
  const real = await original<typeof import("./plan-login.js")>();
  return { ...real, codexLoginBilling: async () => login.codex, livePlanLogin: async (provider: string, _binary: string, omitEnv: readonly string[], env: Record<string, string | undefined>) => {
    login.read.push({ omitEnv, env });
    return provider === "codex" ? login.codex : provider === "claude" ? login.claude : null;
  } };
});
vi.mock("./egress.js", async original => {
  const real = await original<typeof import("./egress.js")>();
  return { ...real, startEgressProxy: (async (...args: Parameters<typeof real.startEgressProxy>) => { login.proxies++; return real.startEgressProxy(...args); }) as typeof real.startEgressProxy };
});
vi.mock("./attest.js", async original => ({ ...await original<typeof import("./attest.js")>(), reportedVersion: async () => "2.1.319 (Claude Code)" }));

import { runOperate } from "./operate.js";
import { run as exec } from "./exec.js";
import { openStore, type Store } from "./store.js";
import type { Runner } from "./builder.js";
import { withActor } from "./actor.js";
import { bindRunToWalk, chainCustodyProblem, clearFallbackChain, setFallbackChain, setPaidGrant, chainJsonOf, chainSealProblem, dispatchEntryOf, fallbackBriefFor, fallbackSettingOf, moveOnIfExhausted, pinnedEntryOf, ranOutOnChain, reconcileWalks } from "./fallback.js";
import { canonicalChainJson, chainFromJson, chainTermsLines, liveChainFromJson, scopeAuthorityOf } from "./scope.js";
import { describeScope } from "./approval-summary.js";
import { setAuthMode } from "./keys.js";
import { cardShowsScope, scopeTermsText, shownTermsDigest } from "./chat-terms.js";
import { planCardText } from "./chat-decide.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PlanSheet } from "./browser/ui/index.js";
import { approvalSheetPartsData } from "./server/task-view-data.js";
import { OK, T0, AGENT_SAID, registerRunner, concludeDone } from "../test/tick-kit.js";
import { termsArgs } from "../test/approval-terms.js";
import { initRepo } from "../test/git-identity.js";

const FIXTURE = JSON.parse(readFileSync(new URL("../test/fixtures/fallback/claude-subscription-weekly-limit.json", import.meta.url), "utf8")) as { terminal: { text: string } };
const PARK = { urgency: "blocking", recap: "The guard needs a policy call: the payout path can fail open or fail closed.", question: "Fail open or fail closed on timeout?",
  options: [{ id: "open", label: "Fail open", consequence: "Payouts continue; bad ones slip through.", reversible: true }, { id: "closed", label: "Fail closed", consequence: "Payouts pause; support tickets.", reversible: true }], recommendation: "closed" };
const later = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

describe("a chain, against real git", () => {
  let base = "", repo = "", db = "", pool = "", lines: string[] = [], token = "", approver = "";
  let runs: { model: string | null; prompt: string; head: string }[] = [];

  const git = async (args: string[], cwd = repo) => (await exec("git", args, { cwd })).stdout.trim();
  const say = (argv: string[], runner?: Runner, now: Date = T0) => {
    const [command = "", ...rest] = argv;
    lines = [];
    return runOperate(command, rest, line => lines.push(line), { databaseFile: db, now, ...(runner === undefined ? {} : { agentRunner: runner }) });
  };
  const payload = () => JSON.parse(lines.join("\n"));
  const seen = async (args: readonly string[], cwd: string) => {
    runs.push({ model: args[args.indexOf("--model") + 1] ?? null, prompt: args[args.indexOf("-p") + 1] ?? "", head: await git(["rev-parse", "HEAD"], cwd) });
  };
  /** What the real run printed: the session's init, then its structural failure result, exit 1. */
  const exhausted = (midTask = true): Runner => async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    await seen(args, cwd);
    if (midTask) await writeFile(join(cwd, "half-done.ts"), "export const half = true;\n");
    const result = { type: "result", subtype: "success", is_error: true, result: FIXTURE.terminal.text, usage: { input_tokens: 0, output_tokens: 0 } };
    return { ...OK, code: 1, stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: "s-1" }), JSON.stringify(result)].join("\n") };
  };
  const finishes: Runner = async (_file, args, options) => {
    const cwd = options?.cwd ?? "";
    await seen(args, cwd);
    await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
    await concludeDone(cwd, args);
    return { ...OK, stdout: AGENT_SAID };
  };
  const byModel = (table: Record<string, Runner>): Runner => (file, args, options) => table[args[args.indexOf("--model") + 1] ?? ""]!(file, args, options);
  const tick = (runner: Runner, now: Date) => say(["tick", "--runner", "builder-1", "--token", token, "--repo", repo, "--pool", pool, "--json"], runner, now);
  const withStore = <T>(use: (store: Store) => T): T => { const store = openStore(db); try { return use(store); } finally { store.close(); } };

  const setUp = async (agents: string | null, paid = false) => {
    token = registerRunner(db, "builder-1", repo);
    await say(["approver", "add", "alex", "--json"]);
    approver = payload().token as string;
    for (const phase of ["build", "plan", "review"]) await say(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approver, "--json"]);
    await say(["task", "add", "seed", "--id", "seed", "--repo", repo]);
    if (agents !== null) {
      await say(["project", "fallback", "--repo", repo, "--agents", agents, ...(paid ? ["--allow-paid"] : []), "--as", "alex", "--token", approver, "--json"]);
      expect(payload().ok, lines.join("\n")).toBe(true);
    }
  };
  const codex: Runner = async (file, args, options) => {
    const cwd = options?.cwd ?? "";
    const stdin = String((options as { stdin?: string } | undefined)?.stdin ?? "");
    const modelAt = args.findIndex(one => one === "--model" || one === "-m");
    runs.push({ model: modelAt >= 0 ? (args[modelAt + 1] ?? null) : null, prompt: `${args.join(" ")}\n${stdin}`, head: await git(["rev-parse", "HEAD"], cwd) });
    expect(file).toContain("codex");
    const name = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(`${args.join(" ")}\n${stdin}`)?.[0];
    await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
    if (name !== undefined) await writeFile(join(cwd, name), JSON.stringify({ version: 1, status: "completed", conclusion: "Finished the guard." }));
    return { ...OK, stdout: [{ type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000000" }, { type: "item.completed", item: { type: "agent_message", text: "Finished the guard." } }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }].map(one => JSON.stringify(one)).join("\n") };
  };
  const weeklyReached = (store: Store, reset: Date) =>
    store.recordProviderLimits({ provider: "claude", plan: "max", windows: [{ window: "seven_day", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset.toISOString(), reached: true }] }, T0);
  const movedLines = () => withStore(store => store.actionLedger({ repos: [repo] }).filter(one => one.action === "work moved to fallback agent"));
  const file = async (id: string) => {
    await say(["task", "add", "the work", "--id", id, "--repo", repo]);
    await say(["task", "scope", id, "--goal", "add a guard on the payout path", "--acceptance", "It is fixed and verified.|manual-review"]);
  };
  const approve = async (id: string) => {
    await say(["task", "approve", id, "--json"]);
    await say(["task", "approve", id, "--yes", "--digest", payload().scope.digest as string, ...termsArgs(db, id), "--as", "alex", "--token", approver]);
  };
  const outcomeOf = (id: string) => (payload().dispatched as { id: string; outcome: string; reason?: string }[]).find(one => one.id === id)!;
  const refOf = (id: string) => withStore(store => store.lookupRef(id)!.id);
  const walks = () => withStore(store => store.handle.prepare("SELECT cursor, state, closed_reason FROM fallback_walk ORDER BY id").all());

  beforeEach(async () => {
    login.codex = "subscription"; login.claude = "subscription"; login.proxies = 0; login.read = [];
    base = realpathSync(await mkdtemp(join(tmpdir(), "toolroll-fallback-")));
    repo = join(base, "repo"); db = join(base, "queue.db"); pool = join(base, "pool"); runs = [];
    await initRepo(git, repo, "README.md", "README");
  });
  afterEach(async () => { await rm(base, { recursive: true, force: true }); });

  test("an agent runs out mid-task: its work is kept, the next approved agent continues it, no strike, and the walk closes", async () => {
    await setUp("claude:opus:plan");
    await file("t-1");
    expect(withStore(store => chainTermsLines(store.getScope("t-1")!)).join("\n")).toContain("Claude opus");
    await approve("t-1");
    await tick(byModel({ sonnet: exhausted(), opus: finishes }), T0);
    expect(outcomeOf("t-1"), lines.join("\n")).toMatchObject({ outcome: "failed", reason: "out of plan — moved to the next approved agent" });
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(0);
    expect(withStore(store => store.getTask("t-1")!.state)).toBe("queued");
    expect(walks()).toMatchObject([{ cursor: 1, state: "open" }]);

    await tick(byModel({ sonnet: exhausted(), opus: finishes }), later(1));
    expect(runs.map(one => one.model)).toEqual(["sonnet", "opus"]);
    // The next agent starts from the first one's work, and is told so.
    expect(await git(["log", "-1", "--format=%B", runs[1]!.head])).toContain("Work in progress");
    expect(await git(["show", `${runs[1]!.head}:half-done.ts`])).toContain("half");
    expect(runs[1]!.prompt).toContain("ran out of its plan");
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
    const stamped = withStore(store => store.handle.prepare("SELECT r.role, r.chain_index, r.model, r.outcome, r.reason, x.chosen FROM run r LEFT JOIN run_route x ON x.run = r.id WHERE r.chain_cycle IS NOT NULL ORDER BY r.id").all());
    expect(stamped).toMatchObject([{ chain_index: 0, model: "sonnet", outcome: "failed", reason: "usage-exhausted" }, { chain_index: 1, model: "opus", outcome: "built", chosen: "fallback" }]);
    await tick(finishes, later(2));
    expect(walks()).toMatchObject([{ cursor: 1, state: "closed", closed_reason: "succeeded" }]);
  });

  test("the move crosses providers: Codex takes over under its own sealed terms, on its own plan", async () => {
    await setUp("codex:gpt-5.5:plan");
    await file("t-1"); await approve("t-1");
    const codex: Runner = async (file, args, options) => {
      const cwd = options?.cwd ?? "";
      const stdin = String((options as { stdin?: string } | undefined)?.stdin ?? "");
      runs.push({ model: args[args.indexOf("--model") + 1] ?? null, prompt: `${args.join(" ")}\n${stdin}`, head: await git(["rev-parse", "HEAD"], cwd) });
      expect(file).toContain("codex");
      const name = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(`${args.join(" ")}\n${stdin}`)?.[0];
      await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
      if (name !== undefined) await writeFile(join(cwd, name), JSON.stringify({ version: 1, status: "completed", conclusion: "Finished the guard." }));
      return { ...OK, stdout: [{ type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000000" }, { type: "item.completed", item: { type: "agent_message", text: "Finished the guard." } }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }].map(one => JSON.stringify(one)).join("\n") };
    };
    const either: Runner = (file, args, options) => (/codex/.test(file) ? codex : exhausted())(file, args, options);
    await tick(either, T0);
    await tick(either, later(1));
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
    expect(runs.length).toBe(2);
    expect(withStore(store => store.handle.prepare("SELECT provider, auth_mode, chain_index FROM run WHERE chain_cycle IS NOT NULL ORDER BY id").all())).toMatchObject([{ provider: "claude", auth_mode: "subscription", chain_index: 0 }, { provider: "codex", auth_mode: "subscription", chain_index: 1 }]);
  });

  test("a parked fallback agent resumes as itself: the same place in the walk, no new edge, and never the base", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    const parks: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      await seen(args, cwd);
      const name = attemptFile(args[args.indexOf("-p") + 1] ?? "", "PARK");
      await writeFile(join(cwd, name!), JSON.stringify(PARK));
      return { ...OK, stdout: JSON.stringify({ result: "parked it" }) };
    };
    await tick(byModel({ sonnet: exhausted(false), opus: parks }), T0);
    await tick(byModel({ sonnet: exhausted(false), opus: parks }), later(1));
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("parked");
    await say(["decide", "1", "--choose", "closed", "--as", "alex", "--token", approver, "--json"], undefined, later(2));
    expect(payload().ok, lines.join("\n")).toBe(true);
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), later(3));
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
    expect(runs.map(one => one.model)).toEqual(["sonnet", "opus", "opus"]);
    expect(withStore(store => store.handle.prepare("SELECT COUNT(*) AS n FROM fallback_move").get()!["n"])).toBe(1);
    expect(withStore(store => store.handle.prepare("SELECT chain_index FROM run WHERE chain_cycle IS NOT NULL ORDER BY id").all())).toEqual([{ chain_index: 0 }, { chain_index: 1 }, { chain_index: 1 }]);
  });

  test("a plan entry whose live login isn't that plan never runs, starts nothing, takes no strike, and waits for a person's retry", async () => {
    await setUp("codex:gpt-5.5:plan");
    await file("t-1"); await approve("t-1");
    login.codex = "api-key";
    const codexRan: string[] = [];
    const either: Runner = async (file, args, options) => { if (/codex/.test(file)) { codexRan.push(file); return { ...OK, code: 1 }; } return exhausted(false)(file, args, options); };
    await tick(either, T0);
    expect(runs.map(one => one.model)).toEqual(["sonnet"]);
    const proxiesBefore = login.proxies;
    // Only a Windows allowlist needs a proxy for the base run.
    if (process.platform === "win32") expect(proxiesBefore).toBeGreaterThan(0);
    else expect(proxiesBefore).toBe(0);
    await tick(either, later(1));
    expect(codexRan).toEqual([]);
    // Refused before anything was started for it: no egress proxy, no spend stamp.
    expect(login.proxies).toBe(proxiesBefore);
    expect(withStore(store => store.handle.prepare("SELECT outcome, reason, provider_started_at FROM run WHERE provider = 'codex'").all())).toEqual([{ outcome: "refused", reason: "fallback-signed-out", provider_started_at: null }]);
    expect(walks()).toMatchObject([{ cursor: 1, state: "closed", closed_reason: "entry-signed-out" }]);
    expect(withStore(store => ({ strikes: store.lookupRef("t-1")!.strikes, state: store.getTask("t-1")!.state }))).toEqual({ strikes: 0, state: "failed" });
    // Blocked with no time limit: hours later nothing runs, no base, no loop.
    const before = runs.length;
    await tick(either, later(24 * 60));
    expect(runs.length).toBe(before);
    expect(withStore(store => diagnoseTaskDispatch(store, "t-1", later(24 * 60)))).toMatchObject({ action: "retry-task" });
    // A person signs Codex in and retries: the base runs, runs out, and Codex takes over.
    login.codex = "subscription";
    await say(["task", "requeue", "t-1", "--as", "alex", "--token", approver, "--json"], undefined, later(24 * 60 + 1));
    expect(payload().ok, lines.join("\n")).toBe(true);
    const codex: Runner = async (_file, _args, options) => {
      const cwd = options?.cwd ?? "";
      codexRan.push("ran");
      const stdin = String((options as { stdin?: string } | undefined)?.stdin ?? "");
      const name = /STANDING-ORDERS-DONE-[0-9a-f]{16}\.json/.exec(`${_args.join(" ")}\n${stdin}`)?.[0];
      await writeFile(join(cwd, "guard.ts"), "export const guarded = true;\n");
      if (name !== undefined) await writeFile(join(cwd, name), JSON.stringify({ version: 1, status: "completed", conclusion: "Finished." }));
      return { ...OK, stdout: [{ type: "thread.started", thread_id: "019a0000-0000-7000-8000-000000000000" }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }].map(one => JSON.stringify(one)).join("\n") };
    };
    const after: Runner = (file, args, options) => (/codex/.test(file) ? codex : exhausted(false))(file, args, options);
    await tick(after, later(24 * 60 + 2));
    await tick(after, later(24 * 60 + 3));
    expect(codexRan).toEqual(["ran"]);
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
  });

  test("the live plan proof reads exactly the environment the child launches with: routing kept, keys shed, by both", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://routing.example.invalid");
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ambient-not-real");
    vi.stubEnv("OPENAI_API_KEY", "sk-foreign-not-real");
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    try {
      await setUp("claude:opus:plan");
      await file("t-1"); await approve("t-1");
      let child: { env: Record<string, string | undefined>; omitEnv: readonly string[] } | null = null;
      const opus: Runner = async (file, args, options) => {
        child = { env: { ...process.env, ...options?.env }, omitEnv: options?.omitEnv ?? [] };
        return finishes(file, args, options);
      };
      await tick(byModel({ sonnet: exhausted(false), opus }), T0);
      await tick(byModel({ sonnet: exhausted(false), opus }), later(1));
      expect(login.read).toHaveLength(1);
      expect(child).not.toBeNull();
      const seen = (side: { env: Record<string, string | undefined>; omitEnv: readonly string[] }) =>
        Object.fromEntries(["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "CLAUDE_CODE_USE_BEDROCK"].map(name => [name, side.omitEnv.includes(name) ? null : side.env[name] ?? null]));
      expect(seen(login.read[0]!)).toEqual(seen(child!));
      expect(seen(child!)).toMatchObject({ ANTHROPIC_BASE_URL: "https://routing.example.invalid", ANTHROPIC_API_KEY: null, OPENAI_API_KEY: null, CLAUDE_CODE_USE_BEDROCK: "1" });
      expect([...login.read[0]!.omitEnv].sort()).toEqual([...child!.omitEnv].sort());
    } finally { vi.unstubAllEnvs(); }
  });

  test("a Claude plan entry runs only when Claude's live sign-in says it's that plan", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    login.claude = "api-key";
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), T0);
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), later(1));
    expect(runs.map(one => one.model)).toEqual(["sonnet"]);
    expect(walks()).toMatchObject([{ cursor: 1, closed_reason: "entry-signed-out" }]);
    expect(withStore(store => store.getTask("t-1")!.state)).toBe("failed");
  });

  test("a provider with no live plan proof can't be a plan fallback: refused when set, and when filed", async () => {
    token = registerRunner(db, "builder-1", repo);
    await say(["approver", "add", "alex", "--json"]);
    approver = payload().token as string;
    for (const phase of ["build", "plan", "review"]) await say(["config", "set", phase, "--provider", "claude", "--model", "sonnet", "--as", "alex", "--token", approver, "--json"]);
    await say(["task", "add", "seed", "--id", "seed", "--repo", repo]);
    await say(["project", "fallback", "--repo", repo, "--agents", "gemini:gemini-2.5-pro:plan", "--as", "alex", "--token", approver, "--json"]);
    expect(payload()).toMatchObject({ ok: false, message: "Toolroll can't check that Gemini is signed in to a plan, so it can't be a plan fallback. Pin it to an API key with paid fallback allowed instead." });
    // A setting written before this rule (or by hand) files the scope unresolved, in the same words.
    withStore(store => store.handle.prepare("INSERT INTO fallback_setting (repo, entries_json, updated_by, updated_at) VALUES (?, ?, 'alex', ?)")
      .run(repo, JSON.stringify([{ provider: "gemini", model: "gemini-2.5-pro", authMode: "subscription" }]), T0.toISOString()));
    await file("t-1");
    expect(withStore(store => store.getScope("t-1")!)).toMatchObject({ profileState: "unresolved", unresolvedReason: expect.stringContaining("can't check that Gemini is signed in to a plan") });
  });

  test("a limit terminal from a session that doesn't match is a protocol refusal, never exhaustion: the base doesn't move", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    const forked: Runner = async (_file, args, options) => {
      await seen(args, options?.cwd ?? "");
      const result = { type: "result", subtype: "success", is_error: true, result: FIXTURE.terminal.text, session_id: "session-B" };
      return { ...OK, code: 1, stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: "session-A" }), JSON.stringify(result)].join("\n") };
    };
    await tick(byModel({ sonnet: forked, opus: finishes }), T0);
    expect(withStore(store => store.handle.prepare("SELECT terminal_class FROM run WHERE model = 'sonnet'").get())).toEqual({ terminal_class: "not-exhausted" });
    expect(walks()).toMatchObject([{ cursor: 0 }]);
    expect(withStore(store => store.handle.prepare("SELECT COUNT(*) AS n FROM fallback_move").get()!["n"])).toBe(0);
  });

  test("a repair turn whose limit terminal comes from another session never moves its attempt", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    let calls = 0;
    const forkedRepair: Runner = async (_file, args, options) => {
      const cwd = options?.cwd ?? "";
      await seen(args, cwd);
      calls++;
      const session = args[args.indexOf("--session-id") + 1] ?? args[args.indexOf("--resume") + 1] ?? "s-1";
      if (calls === 1) {
        await writeFile(join(cwd, "half-done.ts"), "export const half = true;\n");
        return { ...OK, stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: session }), JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "stopped", session_id: session })].join("\n") };
      }
      const result = { type: "result", subtype: "success", is_error: true, result: FIXTURE.terminal.text, session_id: "session-B" };
      return { ...OK, code: 1, stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: session }), JSON.stringify(result)].join("\n") };
    };
    await tick(byModel({ sonnet: forkedRepair, opus: finishes }), T0);
    expect(withStore(store => store.handle.prepare("SELECT COUNT(*) AS n FROM fallback_move").get()!["n"])).toBe(0);
    expect(withStore(store => store.handle.prepare("SELECT terminal_class FROM run WHERE role = 'repair'").all()).every(one => one["terminal_class"] !== "usage-exhausted")).toBe(true);
    expect(runs.some(one => one.model === "opus")).toBe(false);
  });

  test("an agent that commits for itself and then runs out keeps nothing and moves nowhere: the HEAD law holds", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    const commitsThenRunsOut: Runner = async (file, args, options) => {
      const cwd = options?.cwd ?? "";
      await writeFile(join(cwd, "sneaky.ts"), "export const sneaky = true;\n");
      await git(["add", "sneaky.ts"], cwd);
      await git(["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-qm", "agent-made"], cwd);
      await writeFile(join(cwd, "half-done.ts"), "export const half = true;\n");
      return exhausted(false)(file, args, options);
    };
    await tick(byModel({ sonnet: commitsThenRunsOut, opus: finishes }), T0);
    expect(withStore(store => store.handle.prepare("SELECT reason FROM run ORDER BY id DESC LIMIT 1").get())).toMatchObject({ reason: "no-op" });
    expect(await git(["log", "--format=%B", "-3", "toolroll/t-1"])).not.toContain("Work in progress");
    expect(walks()).toMatchObject([{ cursor: 0 }]);
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(1);
  });

  test("running out during a repair turn stops the repairs and moves the owning attempt, with no strike", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    let sonnetCalls = 0;
    const stopsThenRunsOut: Runner = async (file, args, options) => {
      const cwd = options?.cwd ?? "";
      await seen(args, cwd);
      sonnetCalls++;
      const session = args[args.indexOf("--session-id") + 1] ?? args[args.indexOf("--resume") + 1] ?? "s-1";
      if (sonnetCalls === 1) {
        // Changes and no handoff: Toolroll resumes its own session for a short turn.
        await writeFile(join(cwd, "half-done.ts"), "export const half = true;\n");
        return { ...OK, stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: session }), JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "stopped", session_id: session })].join("\n") };
      }
      const result = { type: "result", subtype: "success", is_error: true, result: FIXTURE.terminal.text, session_id: session };
      return { ...OK, code: 1, stdout: [JSON.stringify({ type: "system", subtype: "init", session_id: session }), JSON.stringify(result)].join("\n") };
    };
    await tick(byModel({ sonnet: stopsThenRunsOut, opus: finishes }), T0);
    const rows = withStore(store => store.handle.prepare("SELECT role, terminal_class, chain_index FROM run ORDER BY id").all());
    expect(rows.filter(one => one["role"] === "repair"), lines.join("\n")).toHaveLength(1);
    expect(rows.filter(one => one["role"] === "repair")[0]).toMatchObject({ terminal_class: "usage-exhausted", chain_index: 0 });
    expect(walks()).toMatchObject([{ cursor: 1, state: "open" }]);
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(0);
    await tick(byModel({ sonnet: stopsThenRunsOut, opus: finishes }), later(1));
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
  });

  test("an unrecognised failure never moves: the ordinary road runs, with a strike", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    const broken: Runner = async (_f, args, options) => { await seen(args, options?.cwd ?? ""); return { ...OK, code: 1, stdout: JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "You've hit your monthly spend limit · resets 12am" }) }; };
    await tick(broken, T0);
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(1);
    await tick(broken, later(2));
    expect(runs.length).toBe(2);
    expect(runs.every(one => one.model === "sonnet")).toBe(true);
    expect(walks()).toMatchObject([{ cursor: 0, state: "closed", closed_reason: "entry-ended" }, { cursor: 0, state: "open" }]);
  });

  test("the last agent running out closes the walk and takes the ordinary road", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    await tick(exhausted(false), T0);
    await tick(exhausted(false), later(1));
    expect(runs.map(one => one.model)).toEqual(["sonnet", "opus"]);
    expect(walks()).toMatchObject([{ state: "closed", closed_reason: "chain-ended" }]);
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(1);
  });

  test("primary already out of quota advances pre-dispatch to an approved fallback with capacity, then returns to primary after reset", async () => {
    await setUp("codex:gpt-5.5:plan");
    await file("t-1"); await approve("t-1");
    const reset = later(120);
    withStore(store => weeklyReached(store, reset));

    // Dispatch diagnosis sees the approved fallback has capacity and reports ready.
    expect(withStore(store => diagnoseTaskDispatch(store, "t-1", T0))).toMatchObject({ code: "ready", role: "builder" });

    // First build runs directly on Codex (never spawning exhausted primary sonnet), logs one move, and builds.
    const either: Runner = (file, args, options) => (/codex/.test(file) ? codex : finishes)(file, args, options);
    await tick(either, T0);
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
    expect(runs.map(one => one.model)).toEqual(["gpt-5.5"]);
    expect(walks()).toMatchObject([{ cursor: 1, state: "open" }]);
    expect(movedLines()).toHaveLength(1);
    expect(movedLines()[0]!.detail).toContain("running Codex gpt-5.5 (plan)");

    // After the reset passes, a fresh task runs on the primary again.
    await file("t-2"); await approve("t-2");
    await tick(either, new Date(reset.getTime() + 60_000));
    expect(outcomeOf("t-2").outcome, lines.join("\n")).toBe("built");
    expect(runs.map(one => one.model)).toEqual(["gpt-5.5", "sonnet"]);
  });

  test("Opus-only weekly exhaustion advances pre-dispatch to an approved Sonnet fallback instead of blocking both", async () => {
    await setUp(null);
    await say(["config", "set", "build", "--provider", "claude", "--model", "opus", "--as", "alex", "--token", approver, "--json"]);
    await say(["project", "fallback", "--repo", repo, "--agents", "claude:sonnet:plan", "--as", "alex", "--token", approver, "--json"]);
    expect(payload().ok, lines.join("\n")).toBe(true);
    await file("t-opus"); await approve("t-opus");
    const reset = later(120);
    withStore(store => store.recordProviderLimits({
      provider: "claude", plan: "max",
      windows: [{ window: "seven_day_opus", usedPercent: 100, windowMinutes: 10_080, resetsAt: reset.toISOString(), reached: true }],
    }, T0));

    expect(withStore(store => diagnoseTaskDispatch(store, "t-opus", T0))).toMatchObject({ code: "ready", role: "builder" });
    await tick(byModel({ sonnet: finishes, opus: exhausted(false) }), T0);
    expect(outcomeOf("t-opus").outcome, lines.join("\n")).toBe("built");
    expect(runs.map(one => one.model)).toEqual(["sonnet"]);
    expect(walks()).toMatchObject([{ cursor: 1, state: "open" }]);

    // After seven_day_opus resets, a fresh build returns to Opus.
    await file("t-opus-2"); await approve("t-opus-2");
    await tick(finishes, new Date(reset.getTime() + 60_000));
    expect(outcomeOf("t-opus-2").outcome, lines.join("\n")).toBe("built");
    expect(runs.map(one => one.model)).toEqual(["sonnet", "opus"]);
  });

  test("an API-key base build runs even while Claude's subscription quota window is exhausted", async () => {
    expect(setAuthMode("claude", "api-key")).toEqual({ ok: true });
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-real");
    try {
      await setUp(null);
      await file("t-apikey"); await approve("t-apikey");
      const reset = later(120);
      withStore(store => weeklyReached(store, reset));

      expect(withStore(store => diagnoseTaskDispatch(store, "t-apikey", T0))).toMatchObject({ code: "ready", role: "builder" });
      await tick(finishes, T0);
      expect(outcomeOf("t-apikey").outcome, lines.join("\n")).toBe("built");
      expect(runs.map(one => one.model)).toEqual(["sonnet"]);
    } finally {
      setAuthMode("claude", "subscription");
      vi.unstubAllEnvs();
    }
  });

  test("pre-dispatch skips paid fallback without live grant and never runs a paid per-task --builder without approval", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-real");
    await setUp("claude:opus:api-key", false);
    await file("t-1"); await approve("t-1");
    const reset = later(120);
    withStore(store => weeklyReached(store, reset));

    // Paid grant is off: dispatch reports provider-quota and tick spawns nothing.
    expect(withStore(store => diagnoseTaskDispatch(store, "t-1", T0))).toMatchObject({ code: "provider-quota", condition: "retrying" });
    await tick(finishes, T0);
    expect(outcomeOf("t-1")).toMatchObject({ outcome: "skipped", reason: "provider-quota" });
    expect(runs).toHaveLength(0);

    // A per-task --builder naming the paid fallback agent is refused even when paid fallback is turned on.
    await say(["project", "fallback", "--repo", repo, "--allow-paid", "--as", "alex", "--token", approver, "--json"]);
    await say(["task", "add", "paid builder task", "--id", "t-paid-pin", "--repo", repo, "--builder", "claude:opus", "--json"]);
    expect(payload().ok).toBe(false);
    expect(String(payload().message ?? "")).toContain("cannot bill per use");

    // Meanwhile, the approved chain task (without per-task paid --builder) CAN now run on the approved paid fallback.
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), later(1));
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
    expect(runs.map(one => one.model)).toEqual(["opus"]);
    vi.unstubAllEnvs();
  });

  test("no fallback: usage exhaustion takes no strike, holds until reset (or 30-min hold with no reset), and runs after", async () => {
    await setUp(null);
    await file("t-1"); await approve("t-1");
    const reset = later(120);
    const outMidRun: Runner = async (file, args, options) => { withStore(store => weeklyReached(store, reset)); return exhausted()(file, args, options); };
    await tick(outMidRun, T0);
    expect(outcomeOf("t-1"), lines.join("\n")).toMatchObject({ outcome: "failed", reason: "out of quota — requeued, waits for the reset" });
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(0);
    expect(withStore(store => store.getTask("t-1")!.state)).toBe("queued");

    await tick(finishes, later(5));
    expect(runs.length).toBe(1);
    expect(outcomeOf("t-1")).toMatchObject({ outcome: "skipped", reason: "provider-quota" });

    await tick(finishes, new Date(reset.getTime() + 60_000));
    expect(runs.length).toBe(2);
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
  });

  test("a queued fallback move gives way to the primary once its quota is back: walk closes quota-reset", async () => {
    await setUp("codex:gpt-5.5:plan");
    await file("t-1"); await approve("t-1");
    const reset = later(60);
    const outMidRun: Runner = async (file, args, options) => { withStore(store => weeklyReached(store, reset)); return exhausted()(file, args, options); };
    await tick(outMidRun, T0);
    expect(outcomeOf("t-1"), lines.join("\n")).toMatchObject({ outcome: "failed", reason: "out of plan — moved to the next approved agent" });
    expect(walks()).toMatchObject([{ cursor: 1, state: "open" }]);

    const either: Runner = (file, args, options) => (/codex/.test(file) ? codex : finishes)(file, args, options);
    await tick(either, new Date(reset.getTime() + 60_000));
    expect(runs.map(one => one.model), lines.join("\n")).toEqual(["sonnet", "sonnet"]);
    expect(outcomeOf("t-1").outcome, lines.join("\n")).toBe("built");
    expect(walks()).toMatchObject([{ cursor: 1, state: "closed", closed_reason: "quota-reset" }, { cursor: 0 }]);
  });

  test("a paid entry never runs without the live grant: not at the move, not after it is revoked", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-real");
    await setUp("claude:opus:api-key");
    await file("t-1"); await approve("t-1");
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), T0);
    expect(walks()).toMatchObject([{ cursor: 0, state: "closed", closed_reason: "grant-withheld" }]);
    expect(withStore(store => store.lookupRef("t-1")!.strikes)).toBe(1);
    expect(runs.map(one => one.model)).toEqual(["sonnet"]);

    // Granted, moved, then revoked before the next agent starts: it never starts.
    await say(["project", "fallback", "--repo", repo, "--allow-paid", "--as", "alex", "--token", approver, "--json"]);
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), later(5));
    expect(walks()).toMatchObject([{ state: "closed" }, { cursor: 1, state: "open" }]);
    await say(["project", "fallback", "--repo", repo, "--no-paid", "--as", "alex", "--token", approver, "--json"]);
    const ran = runs.length;
    const next = withStore(store => dispatchEntryOf(store, store.lookupRef("t-1")!.id, "t-1", later(6)));
    expect(next).toBeNull();
    expect(walks()).toMatchObject([{ state: "closed" }, { state: "closed", closed_reason: "grant-withheld" }]);
    expect(runs.length).toBe(ran);
    vi.unstubAllEnvs();
  });

  test("a pinned API-key entry still runs while the builder sees Claude Code's subscription login signed out", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test-not-real");
    await setUp("claude:opus:api-key", true);
    await file("t-1"); await approve("t-1");
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), T0);
    expect(walks()).toMatchObject([{ cursor: 1, state: "open" }]);
    // The builder's next look: the subscription login is gone. It says nothing about the API key the entry spends.
    withStore(store => store.recordProviderReadiness("builder-1", [{ provider: "claude", state: "unavailable", reason: "`claude auth status` says not logged in", probe: "login" }], later(1)));
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), later(2));
    expect(outcomeOf("t-1"), lines.join("\n")).toMatchObject({ outcome: "built" });
    expect(runs.map(one => one.model)).toEqual(["sonnet", "opus"]);
    vi.unstubAllEnvs();
  });

  test("a machine can't change the chain or the grant, or approve a paid one; a chain approved earlier keeps its own terms", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    withStore(store => withActor({ account: "alex", lead: true }, () => {
      expect(setFallbackChain(store, repo, [{ provider: "codex", model: "gpt-5.5", authMode: "api-key" }], "alex", T0).ok).toBe(false);
      expect(setPaidGrant(store, repo, true, "alex", T0).ok).toBe(false);
      expect(clearFallbackChain(store, repo, "alex", T0).ok).toBe(false);
      expect(fallbackSettingOf(store, repo)?.paidGrant).toBeNull();
    }));
    await say(["project", "fallback", "--repo", repo, "--agents", "claude:haiku:plan", "--json"]);
    expect(payload().ok).toBe(false);
    await say(["project", "fallback", "--repo", repo, "--agents", "claude:haiku:plan", "--as", "alex", "--token", approver, "--json"]);
    expect(payload().ok).toBe(true);
    expect(withStore(store => chainTermsLines({ proposedChainJson: store.getScope("t-1")!.approvedChainJson ?? null })).join("\n")).toContain("opus");
  });

  test("a move can't be admitted twice, and a run with no place in the walk spends nothing", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    await tick(byModel({ sonnet: exhausted(false), opus: finishes }), T0);
    const ref = refOf("t-1");
    withStore(store => {
      // The base's run already finished: its place is gone.
      const first = Number(store.handle.prepare("SELECT id FROM run WHERE task_ref = ? ORDER BY id LIMIT 1").get(ref)!["id"]);
      expect(chainCustodyProblem(store, first)).toContain("no longer holds");
      // Replaying the move finds nothing to do.
      expect(moveOnIfExhausted(store, first, "t-1", later(1))).toBeNull();
      expect(store.handle.prepare("SELECT COUNT(*) AS n FROM fallback_move").get()!["n"]).toBe(1);
    });
  });

  test("a crash leaves a walk the reconciler closes: its tail ended with nothing pending", async () => {
    await setUp("claude:opus:plan");
    await file("t-1"); await approve("t-1");
    const dies: Runner = async (_f, args, options) => { await seen(args, options?.cwd ?? ""); return { ...OK, code: 1, stdout: "" }; };
    await tick(dies, T0);
    withStore(store => reconcileWalks(store, later(1)));
    expect(walks()).toMatchObject([{ cursor: 0, state: "closed", closed_reason: "entry-ended" }]);
  });

  test("the seal: a paid chain takes a person's own yes, and every chat card shows the chain in full", async () => {
    await setUp("claude:opus:api-key");
    await file("t-1");
    withStore(store => {
      const scope = store.getScope("t-1")!;
      expect(shownTermsDigest(scope)).not.toBe(shownTermsDigest({ ...scope, proposedChainJson: null }));
      for (const card of [scopeTermsText(scope), planCardText(store, "t-1", scope), planCardText(store, "t-1", scope, undefined, "telegram"), describeScope(scope).join("\n")]) {
        for (const line of chainTermsLines(scope)) expect(card).toContain(line);
      }
      // The web approval sheet, and the task page's approve box built from the same parts: the chain, and the paid
      // agent named before the yes.
      const input = { surface: "task" as const, action: "/t/t-1/approve", csrf: "c", nonce: "n", digest: scope.digest, returnTo: null, scope, planDocument: null, planContract: null,
        revision: null, revisionSourceHref: "", repairChain: null, route: null, coordinator: null, origin: null, deliverable: "branch" as const, releaseCiRunning: false, editHref: "#", notNowHref: "#", sticky: false, earlier: { active: 0, running: 0 }, edit: null };
      const parts = approvalSheetPartsData(input);
      const sheet = renderToStaticMarkup(createElement(PlanSheet, { sheet: parts.sheetData }));
      // The chain is a risk in the approval summary: said whole above the terms, before Approve, never folded.
      const warning = /data-terms-warning=""?>([^<]*)</.exec(sheet)?.[1] ?? "";
      expect(warning.startsWith(chainTermsLines(scope).join(" "))).toBe(true);
      // Each fallback's own access and limits are said too, where they differ from the first agent's.
      expect(warning).toMatch(/Fallback 2 (differs from the first|has the same access and limits as the first)/);
      expect(warning).toMatch(/opus/i);
      expect(warning).toContain("which spends money");
      expect(JSON.stringify(parts.sheetData)).toContain("on an API key, which spends money");
      expect(chainTermsLines(scope).join("\n")).toContain("which spends money");
      // The chat approval card's shared door: a card shows this scope only if it shows the chain, paid warning included.
      expect(scopeTermsText(scope)).toContain("which spends money");
      expect(cardShowsScope(scope, scopeTermsText(scope))).toBe(true);
      expect(cardShowsScope(scope, scopeTermsText({ ...scope, proposedChainJson: null }))).toBe(false);
      expect(chainSealProblem(store, scope, undefined)).toBeNull();
      expect(chainSealProblem(store, scope, { kind: "chat" })).toBeNull();
      for (const kind of ["mode", "grant", "schedule", "lead", "auto-green"]) expect(chainSealProblem(store, scope, { kind }), kind).not.toBeNull();
      expect(withActor({ account: "alex", lead: true }, () => chainSealProblem(store, scope, undefined))).not.toBeNull();
      expect(withActor({ account: "alex", lead: true }, () => store.sealScopeApproval("t-1", "alex", T0))).toBe(false);
    });
  });

  test("a chain from before v115 holds no authority: it decodes, and nothing dispatches on it", async () => {
    await setUp("claude:opus:plan");
    await file("t-1");
    const scope = withStore(store => store.getScope("t-1")!);
    const entries = liveChainFromJson(scope.proposedChainJson ?? null)!;
    expect(chainFromJson(canonicalChainJson(entries))).not.toBeNull();
    expect(liveChainFromJson(canonicalChainJson(entries))).toBeNull();
    const authority = scopeAuthorityOf({ ...scope, proposedChainJson: canonicalChainJson(entries) });
    expect(authority).toMatchObject({ ok: false, reason: "chain" });
  });

  test("an edited chain breaks the seal: the digest covers it", async () => {
    await setUp("claude:opus:plan");
    await file("t-1");
    const scope = withStore(store => store.getScope("t-1")!);
    const entries = liveChainFromJson(scope.proposedChainJson ?? null)!;
    const swapped = chainJsonOf([entries[0]!, { ...entries[1]!, authMode: "api-key" }]);
    expect(scopeAuthorityOf({ ...scope, proposedChainJson: swapped })).toMatchObject({ ok: false, reason: "digest" });
  });
});

test("every read tolerates a database an older build holds: no tables, no chain, no error", () => {
  const store = openStore(":memory:");
  store.handle.exec("DROP TABLE fallback_move; DROP TABLE fallback_walk; DROP TABLE fallback_setting;");
  expect(fallbackSettingOf(store, "/x")).toBeNull();
  expect(dispatchEntryOf(store, 1, "t", T0)).toBeNull();
  expect(pinnedEntryOf(store, 1)).toBeNull();
  expect(chainCustodyProblem(store, 1)).toBeNull();
  expect(bindRunToWalk(store, 1, T0)).toBeNull();
  expect(moveOnIfExhausted(store, 1, "t", T0)).toBeNull();
  expect(ranOutOnChain(store, 1)).toBe(false);
  expect(fallbackBriefFor(store, 1)).toBeNull();
  reconcileWalks(store, T0);
  store.close();
});
