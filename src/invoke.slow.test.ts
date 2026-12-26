/**
 * The invocation gateway: the only door to any provider, and the anchor of
 * the zero-token invariant — provider spawns == runs stamped before the
 * spawn, and every completed process's usage is read, exit code be damned.
 */

import { spawnSync } from "node:child_process";
import ts from "typescript-parser";
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { APPROVE_AGAIN } from "./launch-access.js";
import { GUARD_REFUSAL } from "./toolroll-guard.js";
import { setAuthMode } from "./keys.js";
import { geminiLaunch, keepGeminiChat, prepareGeminiHome, pruneGeminiHomes, seedGeminiSignIn } from "./gemini-home.js";
import { tmpdir } from "node:os";
import { resetAttestationCache } from "./attest.js";
import { dirname, join } from "node:path";
import { addApprover } from "./scope.js";
import { openStore, type Store } from "./store.js";
import { fenceBlocksGit, probeGrants, invokeAgent as invokeGateway, type InvokeResult } from "./invoke.js";
import { register, retireRunnerIfCurrent } from "./runner.js";
import { acquire, release } from "./claim.js";
import * as command from "./exec.js";
import * as fencing from "./agent-fence.js";
import * as projectTools from "./project-tools.js";
import { materializeProjectSkills } from "./project-skills.js";
import type { RunOptions } from "./exec.js";
vi.mock("./exec.js", { spy: true });
vi.mock("./agent-fence.js", { spy: true });
vi.mock("./project-tools.js", { spy: true });


// Gateway tests must use a disposable provider home, never the operator's
// credentials. Private-home setup is mandatory even with an injected runner.
let providerHome: string;
/** The fence fenceFor makes, with its denied paths replaced by `paths` (its grants as made). */
const { fenceFor: realFenceFor } = await vi.importActual<typeof import("./agent-fence.js")>("./agent-fence.js");
function fenceOnly(paths: string[]): void {
  vi.mocked(fencing.fenceFor).mockImplementation((kind, ctx) => ({ ...realFenceFor(kind, ctx), fence: paths }));
}
beforeEach(() => { providerHome = mkdtempSync(join(tmpdir(), "so-invoke-home-")); });
afterEach(() => rmSync(providerHome, { recursive: true, force: true }));
function invokeAgent(...args: Parameters<typeof invokeGateway>): ReturnType<typeof invokeGateway> {
  return invokeGateway(args[0], args[1], args[2], args[3], { keyHome: providerHome, ...args[4] });
}

/** A task with no scope presents the bare word `legacy` for the exact pair
 * it spends as (atomic authority closure): nothing opens unstamped. */
const bareLegacy = (phase: "build" | "plan" | "repair" | "review", provider: string = "claude", model: string | null = null) => ({
  route: { routeDigest: "legacy", phase, provider, model, chosen: "legacy" as const },
});

/** Most of this suite exercises the RAN arm; the union's refusal arms have
 * their own describe below. */
async function invokeRan(...args: Parameters<typeof invokeAgent>) {
  const result: InvokeResult = await invokeAgent(...args);
  if (result.kind !== "ran") throw new Error(`expected a ran outcome, got refused: ${result.reason}`);
  return result.outcome;
}

const T0 = new Date("2026-08-12T06:00:00.000Z");
/** Long enough that the lease is unexpired at every clock a test uses,
 * including the tests that run on the real wall clock. */
const TTL = 10 * 365 * 24 * 3600 * 1000;
const REPO = "/repo/invoke";
const RUNNER = "builder-1";

/** The runner gate's spawn leg (MCP spec v6) re-proves custody immediately
 * before any provider process exists: the runner registered and bound to
 * the task's repo, the task placed, and the run's lease the task's CURRENT
 * live claim. Every run a test invokes gets this real fixture first. */
function registerBuilder(store: Store): void {
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO], now: T0, newToken: () => `tok-${RUNNER}` });
}
function claimTask(store: Store, taskId: string, leaseId: string): number {
  const ref = store.refFor("built-in", taskId).id;
  store.placeTask(ref, REPO);
  const took = acquire(store, ref, RUNNER, { now: T0, token: `tok-${RUNNER}`, newLeaseId: () => leaseId, ttlMs: TTL });
  if (!took.ok) throw new Error(`fixture claim refused: ${took.reason}`);
  return ref;
}
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const GEMINI_OK = { ...OK, stdout: '{"type":"init","session_id":"g-ok"}\n{"type":"result","status":"success"}' };
const CLAUDE = { provider: "claude" as const, model: null };
const ASK = {
  phase: "build" as const,
  brief: "hi",
  maxTurns: 10,
  permissionMode: "acceptEdits",
  skipPermissions: false,
  resumeSession: null,
};

describe("the invocation gateway", () => {
  let store: Store;
  let runId: number;

  beforeEach(() => {
    store = openStore(":memory:");
    registerBuilder(store);
    store.createTask({ id: "t-1", title: "w" }, T0);
    const ref = claimTask(store, "t-1", "lease-1");
    runId = store.startRun({
      taskRef: ref,
      leaseId: "lease-1",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      ...bareLegacy("build", "claude", null), now: T0,
    });
  });

  afterEach(() => store.close());

  test("v105: a run's billing comes from its own stream, and only a keyless run that answered teaches what this computer's Claude does", async () => {
    const home = mkdtempSync(join(tmpdir(), "so-billing-"));
    const keys = join(home, ".standing-orders", "keys");
    mkdirSync(keys, { recursive: true });
    const result = JSON.stringify({ type: "result", subtype: "success", result: "ok", total_cost_usd: 1.5, usage: { input_tokens: 10, output_tokens: 5 } });
    const streaming = (init: Record<string, unknown>, windows: boolean) => async (_file: string, _args: readonly string[], options: { onStreamEvent?: (event: Record<string, unknown>) => void } = {}) => {
      options.onStreamEvent?.({ type: "system", subtype: "init", ...init });
      if (windows) options.onStreamEvent?.({ type: "rate_limit_event", rate_limit_info: { status: "allowed", unifiedWindows: { five_hour: { utilization: 0.1 } } } });
      options.onStreamEvent?.(JSON.parse(result));
      return { ...OK, stdout: `${result}\n` };
    };
    const spend = () => store.handle.prepare("SELECT microusd, billing FROM run_spend WHERE run = ?").get(runId);
    const seen = () => store.handle.prepare("SELECT billing FROM provider_account WHERE provider = 'claude'").get()?.["billing"] ?? null;
    const fresh = (id: string) => {
      store.finishRun(runId, { outcome: "built", now: T0 });
      store.createTask({ id, title: id }, T0);
      runId = store.startRun({ taskRef: claimTask(store, id, `lease-${id}`), leaseId: `lease-${id}`, runner: RUNNER, branch: id, worktree: `/w/${id}`, ...bareLegacy("build", "claude", null), now: T0 });
    };
    try {
      writeFileSync(join(keys, "claude.auth"), "subscription");
      // On the plan: its windows prove it; $0, and the computer's Claude is its plan.
      await invokeRan(store, runId, CLAUDE, ASK, { runner: streaming({ apiKeySource: "none", model: "claude-sonnet-5" }, true), keyHome: home });
      expect(spend()).toEqual({ microusd: 0, billing: "subscription" });
      expect(seen()).toBe("subscription");
      // "none" without windows (a gateway's token): a key, and now the computer's Claude bills one.
      fresh("t-gateway");
      await invokeRan(store, runId, CLAUDE, ASK, { runner: streaming({ apiKeySource: "none", model: "claude-sonnet-5" }, false), keyHome: home });
      expect(spend()).toEqual({ microusd: 1_500_000, billing: "api-key" });
      expect(seen()).toBe("api-key");
      // A key we gave it bills the key, and teaches nothing about the computer's own Claude.
      store.handle.prepare("UPDATE provider_account SET billing = 'subscription'").run();
      writeFileSync(join(keys, "claude.auth"), "api-key");
      writeFileSync(join(keys, "claude"), `sk-ant-${"x".repeat(24)}`);
      fresh("t-keyed");
      await invokeRan(store, runId, CLAUDE, ASK, { runner: streaming({ apiKeySource: "ANTHROPIC_API_KEY", model: "claude-sonnet-5" }, false), keyHome: home });
      expect(spend()).toEqual({ microusd: 1_500_000, billing: "api-key" });
      expect(seen()).toBe("subscription");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("nothing spends without an open run", async () => {
    await expect(
      invokeRan(store, 999, CLAUDE, ASK, { runner: async () => OK }),
    ).rejects.toThrow(/not an open attempt/);

    store.finishRun(runId, { outcome: "built", now: T0 });
    await expect(
      invokeRan(store, runId, CLAUDE, ASK, { runner: async () => OK }),
    ).rejects.toThrow(/not an open attempt/);
  });

  test("a run opened for one provider refuses to spawn another", async () => {
    // The run row says claude (the default); codex about to spawn against
    // it is a session id that means nothing — refused structurally.
    await expect(
      invokeRan(store, runId, { provider: "codex", model: null }, ASK, {
        runner: async () => OK,
      }),
    ).rejects.toThrow(/about to spawn/);
    // Nothing was stamped: the refusal precedes the spend.
    expect(store.getRun(runId)?.providerStartedAt).toBeNull();
  });

  test("the stamp precedes the spawn — a crash between the two lies in the honest direction", async () => {
    let stampAtSpawn: string | null = null;
    await invokeRan(store, runId, CLAUDE, ASK, {
      clock: () => T0,
      runner: async () => {
        stampAtSpawn = store.getRun(runId)?.providerStartedAt ?? null;
        return OK;
      },
    });

    expect(stampAtSpawn).toBe(T0.toISOString());
  });

  test("a CLI that refuses a build's own flags before any turn leaves the run not started, with its diagnostic", async () => {
    let stampAtSpawn: string | null = null;
    const result = await invokeAgent(store, runId, CLAUDE, ASK, {
      clock: () => T0,
      runner: async () => {
        stampAtSpawn = store.getRun(runId)?.providerStartedAt ?? null;
        return { ...OK, code: 1, stderr: "error: unknown option '--setting-sources'\n" };
      },
    });
    expect(stampAtSpawn).toBe(T0.toISOString());
    expect(result).toMatchObject({ kind: "refused", reason: "provider-unattested", diagnostic: expect.stringContaining("doesn't support --setting-sources") });
    expect(store.getRun(runId)?.providerStartedAt).toBeNull();
    // A turn that did run keeps its stamp whatever it ended with.
    await invokeRan(store, runId, CLAUDE, ASK, { clock: () => T0, runner: async () => ({ ...OK, code: 1, stderr: "boom" }) });
    expect(store.getRun(runId)?.providerStartedAt).toBe(T0.toISOString());
  });

  test("a Claude build sheds plugins named in the environment; a review is left as it was", async () => {
    let omitted: readonly string[] = [];
    await invokeRan(store, runId, CLAUDE, ASK, {
      env: { CLAUDE_CODE_PLUGIN_DIRS: "/plugins/sentinel", CLAUDE_CODE_PLUGIN_SEED_DIR: "/plugins/seed", CLAUDE_CODE_ENTRYPOINT: "cli" },
      runner: async (_file, _args, options) => { omitted = options?.omitEnv ?? []; return OK; },
    });
    expect(omitted).toEqual(expect.arrayContaining(["CLAUDE_CODE_PLUGIN_DIRS", "CLAUDE_CODE_PLUGIN_SEED_DIR"]));
    expect(omitted).not.toContain("CLAUDE_CODE_ENTRYPOINT");
  });

  test("the provider gets a disposable control database, never the caller's live one", async () => {
    let childDb: string | undefined;
    await invokeRan(store, runId, CLAUDE, ASK, {
      env: { STANDING_ORDERS_DB: "/operator/live/orders.db" },
      runner: async (_file, _args, options) => {
        childDb = options?.env?.["STANDING_ORDERS_DB"];
        expect(childDb).toBeDefined();
        expect(childDb).not.toBe("/operator/live/orders.db");
        expect(existsSync(dirname(childDb!))).toBe(true);
        return OK;
      },
    });

    expect(childDb).toBeDefined();
    expect(existsSync(dirname(childDb!))).toBe(false);
  });

  test("usage is read off every completed process, nonzero exits included", async () => {
    const envelope = JSON.stringify({
      result: "half done, then it broke",
      usage: { input_tokens: 41_000, output_tokens: 2_500 },
      total_cost_usd: 0.4321,
    });
    const result = await invokeRan(store, runId, CLAUDE, ASK, {
      runner: async () => ({ ...OK, code: 1, stdout: envelope, stderr: "boom" }),
    });

    expect(result.code).toBe(1);
    expect(result.finalMessage).toBe("half done, then it broke");
    expect(result.usage).toMatchObject({ tokensIn: 41_000, tokensOut: 2_500, costUsd: 0.4321 });
    expect(store.getRun(runId)).toMatchObject({ tokensIn: 41_000, tokensOut: 2_500, costUsd: 0.4321 });
  });

  test("v140: the run keeps the exact model its session's own init reported, never the agent's words", async () => {
    const stdout = [
      { type: "system", subtype: "init", session_id: "s-model", model: "claude-sonnet-4-5-20250929" },
      { type: "result", subtype: "success", session_id: "s-model", result: "I ran on claude-opus-9", num_turns: 3, total_cost_usd: 0.2, usage: { input_tokens: 10, output_tokens: 5 } },
    ].map(line => JSON.stringify(line)).join("\n");
    await invokeAgent(store, runId, CLAUDE, ASK, { runner: async () => ({ ...OK, stdout }) });
    expect(store.getRun(runId)).toMatchObject({ modelReported: "claude-sonnet-4-5-20250929", agentTurns: 3, costUsd: 0.2 });
  });

  test("what was not measured stays NULL — never a fabricated zero", async () => {
    await invokeRan(store, runId, CLAUDE, ASK, {
      runner: async () => ({ ...OK, stdout: "not json at all" }),
    });

    expect(store.getRun(runId)).toMatchObject({ tokensIn: null, tokensOut: null, costUsd: null, modelReported: null });
    // But the spawn itself is on the record regardless.
    expect(store.getRun(runId)?.providerStartedAt).not.toBeNull();
  });

  test("a run whose cost could not be read is charged its dollar cap, said so; with no cap it is unmeasured, said so", async () => {
    // What the Claude transport keeps when the main result was too large and its cost was out of reach.
    const unknown = JSON.stringify({ type: "result", subtype: "standing-orders-stream-event-overflow", is_error: true, result: "too large", total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 1 }, standing_orders_cost_unknown: true });
    const note = () => JSON.parse(String(store.handle.prepare("SELECT usage_json FROM run WHERE id = ?").get(runId)?.["usage_json"])) as Record<string, unknown>;
    const capped = await invokeAgent(store, runId, CLAUDE, { ...ASK, maxBudgetUsd: 3 }, { runner: async () => ({ ...OK, code: 1, stdout: unknown }) });
    expect(capped.kind).toBe("ran");
    expect(store.getRun(runId)).toMatchObject({ costUsd: 3, tokensIn: 10 });
    expect(note()).toEqual({ cost_note: "cost unknown, charged at the cap", usage: { input_tokens: 10, output_tokens: 1 } });
    // PR #263 review: and the run's money is unknown by its sticky column, whatever later turns write over the note.
    expect(store.handle.prepare("SELECT cost_unknown FROM run WHERE id = ?").get(runId)?.["cost_unknown"]).toBe(1);

    store.finishRun(runId, { outcome: "built", now: T0 });
    store.createTask({ id: "t-uncapped", title: "u" }, T0);
    runId = store.startRun({ taskRef: claimTask(store, "t-uncapped", "lease-u"), leaseId: "lease-u", runner: RUNNER, branch: "u", worktree: "/w/u", ...bareLegacy("build", "claude", null), now: T0 });
    await invokeAgent(store, runId, CLAUDE, ASK, { runner: async () => ({ ...OK, code: 1, stdout: unknown }) });
    expect(store.getRun(runId)?.costUsd).toBeNull();
    expect(note()["cost_note"]).toBe("cost unknown, no dollar cap applied: unmeasured");
    expect(store.handle.prepare("SELECT cost_unknown FROM run WHERE id = ?").get(runId)?.["cost_unknown"]).toBe(1);
  });

  test("negative or non-numeric usage is a lie, not a measurement", async () => {
    await invokeRan(store, runId, CLAUDE, ASK, {
      runner: async () => ({
        ...OK,
        stdout: JSON.stringify({ usage: { input_tokens: -5, output_tokens: "many" }, total_cost_usd: "cheap" }),
      }),
    });
    expect(store.getRun(runId)).toMatchObject({ tokensIn: null, tokensOut: null, costUsd: null });
  });

  test("a codex run parses the retained JSONL — tokens measured, dollars honestly NULL", async () => {
    store.createTask({ id: "t-2", title: "w2" }, T0);
    const ref2 = claimTask(store, "t-2", "lease-2");
    const codexRun = store.startRun({
      taskRef: ref2, leaseId: "lease-2", runner: "builder-1",
      branch: "b", worktree: "/w", provider: "codex", ...bareLegacy("build", "codex", null), now: T0,
    });
    const jsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "thread-abc" }),
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done and dusted" } }),
      JSON.stringify({ type: "turn.completed", usage: { input_tokens: 9_000, output_tokens: 800, cached_input_tokens: 5_000 } }),
    ].join("\n");
    const result = await invokeRan(
      store, codexRun, { provider: "codex", model: "gpt-5-codex" }, ASK,
      { runner: async () => ({ ...OK, stdout: jsonl }) },
    );
    expect(result.sessionId).toBe("thread-abc");
    expect(result.finalMessage).toBe("done and dusted");
    expect(result.initFailed).toBe(false);
    // cached tokens ride the raw record only — input is input.
    expect(store.getRun(codexRun)).toMatchObject({ sessionId: "thread-abc", tokensIn: 9_000, tokensOut: 800, costUsd: null });
  });

  /** M5 provider audit: init failure is observed structurally, never guessed. */
  const codexRunFor = (id: string) => {
    store.createTask({ id, title: "w" }, T0);
    return store.startRun({
      taskRef: claimTask(store, id, `lease-${id}`), leaseId: `lease-${id}`, runner: "builder-1",
      branch: "b", worktree: "/w", provider: "codex", ...bareLegacy("build", "codex", null), now: T0,
    });
  };

  test.each([
    ["no thread.started and nothing to show is an init failure", "t-init-1", { code: 1, stdout: "", stderr: "error: bad config.toml" }, true, null],
    ["a completed turn without the init event is NOT an init failure", "t-init-2", { stdout: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fine" } }) }, false, null],
    ["a nonzero exit WITH an agent message is a failed turn, never an init failure (audit C-8)", "t-init-4", { code: 1, stdout: JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "I tried and failed" } }), stderr: "turn failed" }, false, "I tried and failed"],
    ["a timeout is a timeout, not an init failure", "t-init-3", { code: 1, stdout: "", timedOut: true }, false, null],
  ] as const)("codex init classification: %s", async (_label, task, reply, initFailed, finalMessage) => {
    const id = codexRunFor(task);
    const result = await invokeRan(store, id, { provider: "codex", model: null }, ASK, {
      runner: async () => ({ ...OK, ...reply }),
    });
    expect(result.initFailed).toBe(initFailed);
    if (finalMessage !== null) expect(result.finalMessage).toBe(finalMessage);
    if ("timedOut" in reply) expect(result.timedOut).toBe(true);
  });

  test("claude gained the init signal with the streaming transport — an empty failed stream is an init failure", async () => {
    const result = await invokeRan(store, runId, CLAUDE, ASK, {
      runner: async () => ({ ...OK, code: 1, stderr: "exploded before the harness" }),
    });
    expect(result.initFailed).toBe(true);
  });

  test("an error result's prose never suppresses provider-init (arc 1 finding 15)", async () => {
    // A startup death that still emitted an origin-less error result: the
    // diagnostic text lands in finalMessage, but text is not an attempt.
    store.createTask({ id: "t-err", title: "w" }, T0);
    const errRun = store.startRun({
      taskRef: claimTask(store, "t-err", "lease-err"), leaseId: "lease-err", runner: "builder-1",
      branch: "b", worktree: "/w", provider: "claude", ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = JSON.stringify({
      type: "result", subtype: "error_during_execution", is_error: true,
      result: "credential rejected before any turn", session_id: "s-dead",
    });
    const result = await invokeRan(store, errRun, CLAUDE, ASK, {
      runner: async () => ({ ...OK, code: 1, stdout: stream, stderr: "" }),
    });
    expect(result.finalMessage).toBe("credential rejected before any turn");
    expect(result.initFailed).toBe(true);
  });

  test("a present auth-mode file that says neither word is REFUSED at the spawn before any stamp — never the lenient subscription default (atomic authority closure)", async () => {
    // The C3 reproduction: claude.auth set to `not-a-mode` used to be read
    // leniently as `subscription`, so an ordinary approved scope spawned
    // under a credential nothing had proved. The strict reader refuses in
    // words, value-shaped, with no process and no start stamp.
    const home = mkdtempSync(join(tmpdir(), "so-auth-mode-"));
    try {
      mkdirSync(join(home, ".standing-orders", "keys"), { recursive: true });
      writeFileSync(join(home, ".standing-orders", "keys", "claude.auth"), "not-a-mode");
      let spawned = false;
      const result = await invokeAgent(store, runId, CLAUDE, ASK, {
        runner: async () => {
          spawned = true;
          return OK;
        },
        keyHome: home,
      });
      expect(result).toMatchObject({ kind: "refused", reason: "auth-mode", diagnostic: expect.stringContaining('says "not-a-mode", not subscription or api-key') });
      expect(spawned).toBe(false);
      expect(store.getRun(runId)?.providerStartedAt ?? null).toBeNull();
      // Restated, the same run spawns.
      writeFileSync(join(home, ".standing-orders", "keys", "claude.auth"), "subscription");
      const again = await invokeAgent(store, runId, CLAUDE, ASK, { runner: async () => OK, keyHome: home });
      expect(again.kind).toBe("ran");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    "apiKeyHelper", "forceLoginMethod", "env.ANTHROPIC_API_KEY", "env.ANTHROPIC_BASE_URL", "env.ANTHROPIC_AUTH_TOKEN",
    "env.CLAUDE_CODE_USE_BEDROCK", "env.CLAUDE_CODE_SKIP_BEDROCK_AUTH", "env.ANTHROPIC_BEDROCK_BASE_URL",
    "env.AWS_ACCESS_KEY_ID", "env.AWS_SECRET_ACCESS_KEY", "env.AWS_SESSION_TOKEN", "env.AWS_PROFILE",
    "env.AWS_REGION", "env.AWS_DEFAULT_REGION", "env.AWS_BEARER_TOKEN_BEDROCK", "env.ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
    "env.CLAUDE_CODE_USE_VERTEX", "env.CLAUDE_CODE_SKIP_VERTEX_AUTH", "env.ANTHROPIC_VERTEX_BASE_URL",
    "env.ANTHROPIC_VERTEX_PROJECT_ID", "env.CLOUD_ML_REGION", "env.GOOGLE_APPLICATION_CREDENTIALS", "env.GOOGLE_CLOUD_PROJECT",
  ])("Claude settings-dependent auth refuses %s without spawning or exposing values", async key => {
    const home = mkdtempSync(join(tmpdir(), "so-claude-settings-"));
    const secret = ["sk", "ant", "test", "x".repeat(30)].join("-");
    const path = join(home, ".claude", "settings.json");
    mkdirSync(dirname(path));
    const settings = JSON.stringify(key.startsWith("env.") ? { env: { [key.slice(4)]: secret } } : { [key]: secret });
    writeFileSync(path, settings);
    let spawned = 0;
    try {
      for (const phase of ["plan", "build", "repair"] as const) {
        const result = await invokeAgent(store, runId, CLAUDE, { ...ASK, phase }, { keyHome: home, runner: async () => { spawned++; return OK; } });
        expect(result).toMatchObject({ kind: "refused", reason: "auth-mode", diagnostic: expect.stringContaining(key) });
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(JSON.stringify(store.getRun(runId))).not.toContain(secret);
        if (result.kind === "refused") expect(result.diagnostic).toContain("Isolated builds do not load that file");
      }
      expect(spawned).toBe(0);
      expect(store.getRun(runId)?.providerStartedAt).toBeNull();
      expect(readFileSync(path, "utf8")).toBe(settings);
      // Review keeps its previous launch path even with settings-based auth.
      expect((await invokeAgent(store, runId, CLAUDE, { ...ASK, phase: "review" }, { keyHome: home, runner: async () => { spawned++; return OK; } })).kind).toBe("ran");
      expect(spawned).toBe(1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("Claude auth preflight handles missing, unrelated, malformed and unreadable settings without leaking their contents", async () => {
    const home = mkdtempSync(join(tmpdir(), "so-claude-settings-"));
    const path = join(home, ".claude", "settings.json");
    mkdirSync(dirname(path));
    const secret = ["sk", "ant", "test", "y".repeat(30)].join("-");
    let spawned = 0;
    const invoke = () => invokeAgent(store, runId, CLAUDE, ASK, { keyHome: home, runner: async () => { spawned++; return OK; } });
    try {
      for (const malformed of [`{"apiKeyHelper":"${secret}`, "null", "[]"]) {
        writeFileSync(path, malformed);
        const result = await invoke();
        expect(result).toMatchObject({ kind: "refused", reason: "auth-mode", diagnostic: expect.stringContaining("settings.json") });
        expect(JSON.stringify(result)).not.toContain(secret);
      }
      rmSync(path);
      mkdirSync(path); // A deterministic read failure, even when tests run as root.
      expect(await invoke()).toMatchObject({ kind: "refused", diagnostic: expect.stringContaining("Can't read") });
      expect(spawned).toBe(0);
      expect(store.getRun(runId)?.providerStartedAt).toBeNull();
      rmSync(path, { recursive: true });
      expect((await invoke()).kind).toBe("ran");
      writeFileSync(path, JSON.stringify({ hooks: {}, theme: "dark", env: { EDITOR: "vim", [secret]: secret } }));
      expect((await invoke()).kind).toBe("ran");
      expect(spawned).toBe(2);
      // Hidden by a sandbox around the plane (permission denied), the CLI still signs in from its keychain: it runs.
      if (process.getuid?.() !== 0) {
        chmodSync(path, 0o000);
        expect((await invoke()).kind).toBe("ran");
        expect(spawned).toBe(3);
        chmodSync(path, 0o600);
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("the spawn leg refuses after a takeover between acquire and invoke — the lease is no longer current (runner-custody)", async () => {
    // The takeover: a new process registers the same name. register()
    // reclaims whatever the old holder had, so lease-1 stops being the
    // task's live claim — and the custody proof at the spawn stamp, not any
    // earlier check, is what notices.
    register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO], now: T0, newToken: () => "tok-rotated" });
    let spawned = false;
    const result = await invokeAgent(store, runId, CLAUDE, ASK, {
      runner: async () => {
        spawned = true;
        return OK;
      },
    });
    expect(result).toMatchObject({ kind: "refused", reason: "runner-custody" });
    // No process, no spend: the start stamp never landed.
    expect(spawned).toBe(false);
    expect(store.getRun(runId)?.providerStartedAt).toBeNull();
  });

  test("the spawn leg refuses a runner retired between acquire and invoke, even with the claim still live (runner-custody)", async () => {
    // Retirement releases nothing — the claim row stays live — so this pins
    // the retired-runner arm of the custody proof specifically, not a lease
    // side effect.
    const retired = retireRunnerIfCurrent(store, RUNNER, `tok-${RUNNER}`, T0);
    expect(retired).toMatchObject({ ok: true });
    let spawned = false;
    const result = await invokeAgent(store, runId, CLAUDE, ASK, {
      runner: async () => {
        spawned = true;
        return OK;
      },
    });
    expect(result).toMatchObject({ kind: "refused", reason: "runner-custody" });
    expect(spawned).toBe(false);
    expect(store.getRun(runId)?.providerStartedAt).toBeNull();
  });

  test("an observed init is never an init failure, whatever else went wrong", async () => {
    store.createTask({ id: "t-init-ok", title: "w" }, T0);
    const okRun = store.startRun({
      taskRef: claimTask(store, "t-init-ok", "lease-io"), leaseId: "lease-io", runner: "builder-1",
      branch: "b", worktree: "/w", provider: "claude", ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = JSON.stringify({ type: "system", subtype: "init", session_id: "s-up" });
    const result = await invokeRan(store, okRun, CLAUDE, ASK, {
      runner: async () => ({ ...OK, code: 1, stdout: stream, stderr: "died mid-turn" }),
    });
    expect(result.initFailed).toBe(false);
    expect(result.sessionId).toBe("s-up");
  });

  test("Claude init/result session disagreement is a typed provider-protocol refusal", async () => {
    store.createTask({ id: "t-session-conflict", title: "w" }, T0);
    const conflictRun = store.startRun({
      taskRef: claimTask(store, "t-session-conflict", "lease-session-conflict"),
      leaseId: "lease-session-conflict",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      provider: "claude",
      ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-init" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "s-result",
        usage: { input_tokens: 11, output_tokens: 2 },
      }),
    ].join("\n");
    const result = await invokeAgent(store, conflictRun, CLAUDE, ASK, {
      runner: async (_file, _args, options) => {
        options?.onSessionId?.("s-init");
        return { ...OK, stdout: stream };
      },
    });
    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/different session ids/),
    });
    // Spend and the first announced identity remain durable, but neither
    // can pass this turn into a handoff or correction.
    expect(store.getRun(conflictRun)).toMatchObject({ sessionId: "s-init", tokensIn: 11, tokensOut: 2 });
  });

  test("conflicting Claude init events are a typed provider-protocol refusal", async () => {
    store.createTask({ id: "t-init-session-conflict", title: "w" }, T0);
    const conflictRun = store.startRun({
      taskRef: claimTask(store, "t-init-session-conflict", "lease-init-session-conflict"),
      leaseId: "lease-init-session-conflict",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      provider: "claude",
      ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-first" }),
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-second" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "s-first",
        usage: { input_tokens: 17, output_tokens: 4 },
      }),
    ].join("\n");
    const result = await invokeAgent(store, conflictRun, CLAUDE, ASK, {
      runner: async (_file, _args, options) => {
        options?.onSessionId?.("s-first");
        options?.onSessionId?.("s-second");
        return { ...OK, stdout: stream };
      },
    });
    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/conflicting system\/init session ids/),
    });
    expect(store.getRun(conflictRun)).toMatchObject({ sessionId: "s-first", tokensIn: 17, tokensOut: 4 });
  });

  test("the callback and retained envelope reconcile through one trimmed durable identity", async () => {
    store.createTask({ id: "t-session-canonical", title: "w" }, T0);
    const canonicalRun = store.startRun({
      taskRef: claimTask(store, "t-session-canonical", "lease-session-canonical"),
      leaseId: "lease-session-canonical",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      provider: "claude",
      ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "\t session-one " }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: " session-one\n",
      }),
    ].join("\n");
    const result = await invokeAgent(store, canonicalRun, CLAUDE, ASK, {
      runner: async (_file, _args, options) => {
        options?.onSessionId?.("  session-one  ");
        return { ...OK, stdout: stream };
      },
    });
    expect(result).toMatchObject({ kind: "ran", outcome: { sessionId: "session-one" } });
    expect(store.getRun(canonicalRun)?.sessionId).toBe("session-one");
  });

  test("a resume must match the session already bound to its run before spawn", async () => {
    store.stampRun(runId, { sessionId: "session-on-row" });
    let spawned = false;

    await expect(
      invokeAgent(store, runId, CLAUDE, { ...ASK, resumeSession: "session-on-argv" }, {
        runner: async () => {
          spawned = true;
          return OK;
        },
      }),
    ).rejects.toThrow(/records session session-on-row but was asked to resume session-on-argv/);

    expect(spawned).toBe(false);
    expect(store.getRun(runId)).toMatchObject({ sessionId: "session-on-row", providerStartedAt: null });
  });

  test("a resumed provider must return the exact durable session, never a fork", async () => {
    store.stampRun(runId, { sessionId: "session-original" });
    const forked = JSON.stringify({ result: "done", session_id: "session-forked" });

    const result = await invokeAgent(store, runId, CLAUDE, { ...ASK, resumeSession: "session-original" }, {
      runner: async (_file, _args, options) => {
        options?.onSessionId?.("session-forked");
        return { ...OK, stdout: forked };
      },
    });

    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/different from the exact identity recorded for resume/),
      finalMessage: "done",
    });
    expect(store.getRun(runId)?.sessionId).toBe("session-original");
  });

  test("a durable callback identity that differs from the retained envelope fails closed", async () => {
    store.createTask({ id: "t-session-durable-conflict", title: "w" }, T0);
    const durableRun = store.startRun({
      taskRef: claimTask(store, "t-session-durable-conflict", "lease-session-durable-conflict"),
      leaseId: "lease-session-durable-conflict",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      provider: "claude",
      ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "session-from-envelope" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "session-from-envelope",
        usage: { input_tokens: 7, output_tokens: 3 },
      }),
    ].join("\n");
    const result = await invokeAgent(store, durableRun, CLAUDE, ASK, {
      runner: async (_file, _args, options) => {
        options?.onSessionId?.("session-from-callback");
        return { ...OK, stdout: stream };
      },
    });
    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/transport callback/),
    });
    expect(store.getRun(durableRun)).toMatchObject({
      sessionId: "session-from-callback",
      tokensIn: 7,
      tokensOut: 3,
    });
  });

  test("an explicit failed terminal cannot become success through process exit 0", async () => {
    store.createTask({ id: "t-zero-failed", title: "w" }, T0);
    const failedRun = store.startRun({
      taskRef: claimTask(store, "t-zero-failed", "lease-zero-failed"),
      leaseId: "lease-zero-failed",
      runner: "builder-1",
      branch: "b",
      worktree: "/w",
      provider: "claude",
      ...bareLegacy("build", "claude", null), now: T0,
    });
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "failed-session" }),
      JSON.stringify({
        type: "result",
        subtype: "error_during_execution",
        is_error: true,
        result: "the turn failed",
        session_id: "failed-session",
        usage: { input_tokens: 13, output_tokens: 1 },
      }),
    ].join("\n");
    const result = await invokeAgent(store, failedRun, CLAUDE, ASK, {
      runner: async () => ({ ...OK, stdout: stream }),
    });
    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/failed terminal/),
    });
    expect(store.getRun(failedRun)).toMatchObject({ sessionId: "failed-session", tokensIn: 13, tokensOut: 1 });
  });

  test("a late Claude transport-overflow witness refuses an otherwise valid result without losing its usage", async () => {
    const stream = [
      JSON.stringify({ type: "system", subtype: "init", session_id: "s-overflow-order" }),
      JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "s-overflow-order",
        usage: { input_tokens: 23, output_tokens: 6 },
      }),
      JSON.stringify({
        type: "result",
        subtype: "standing-orders-stream-event-overflow",
        is_error: true,
        result: '{"type":"standing-orders.stream-event-overflow"}',
      }),
    ].join("\n");

    const result = await invokeAgent(store, runId, CLAUDE, ASK, {
      runner: async (_file, _args, options) => {
        options?.onSessionId?.("s-overflow-order");
        return { ...OK, stdout: stream };
      },
    });

    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/failed terminal/),
      finalMessage: "done",
    });
    expect(store.getRun(runId)).toMatchObject({ sessionId: "s-overflow-order", tokensIn: 23, tokensOut: 6 });
  });
});

describe("the attested gateway (Phase 3): gemini refusals are values", () => {
  let store: Store;
  let dir: string;
  let savedPath: string | undefined;

  const fakeGemini = (version: string): void => {
    const path = join(dir, "gemini");
    writeFileSync(path, `#!/bin/sh\necho "${version}"\n`);
    chmodSync(path, 0o755);
  };

  const geminiRun = (id: string): number => {
    store.createTask({ id, title: "w" }, T0);
    return store.startRun({
      taskRef: claimTask(store, id, `lease-${id}`), leaseId: `lease-${id}`, runner: "builder-1",
      branch: "b", worktree: "/w", provider: "gemini", ...bareLegacy("build", "gemini", null), now: T0,
    });
  };

  const GEMINI = { provider: "gemini" as const, model: "gemini-2.5-pro" };

  beforeEach(() => {
    store = openStore(":memory:");
    registerBuilder(store);
    dir = mkdtempSync(join(tmpdir(), "invoke-attest-"));
    savedPath = process.env["PATH"];
    process.env["PATH"] = `${dir}:${savedPath ?? ""}`;
    resetAttestationCache();
  });

  afterEach(() => {
    if (savedPath !== undefined) process.env["PATH"] = savedPath;
    rmSync(dir, { recursive: true, force: true });
    resetAttestationCache();
    store.close();
  });

  test("overlapping Gemini launches isolate sign-in and state, and clean up on exit and a thrown runner", async () => {
    fakeGemini("0.57.0");
    setAuthMode("gemini", "subscription", providerHome);
    const source = join(providerHome, ".gemini");
    mkdirSync(source);
    writeFileSync(join(source, "oauth_creds.json"), "fixture", { mode: 0o600 });
    writeFileSync(join(source, "settings.json"), '{"security":{"auth":{"selectedType":"oauth-personal"}}}');
    mkdirSync(join(source, "policies"));
    writeFileSync(join(source, "policies", "local.toml"), 'decision = "deny"');
    writeFileSync(join(source, "projects.json"), "original");
    const paths: string[] = [];
    let release!: () => void;
    const together = new Promise<void>(resolve => { release = resolve; });
    const launch = (id: string) => invokeAgent(store, geminiRun(id), GEMINI, ASK, {
      env: { GEMINI_CLI_HOME: dir, GEMINI_DIR: dir },
      runner: async (_file, _args, options) => {
        const env = command.resolveChildEnv(options!)!;
        const path = env["GEMINI_DIR"]!;
        paths.push(path);
        if (paths.length === 2) release();
        await together;
        expect(path).toBe(join(env["GEMINI_CLI_HOME"]!, ".gemini"));
        expect(statSync(path).mode & 0o777).toBe(0o700);
        const auth = join(path, "oauth_creds.json");
        expect(statSync(auth).mode & 0o777).toBe(0o600);
        expect(readFileSync(auth, "utf8")).toBe("fixture");
        expect(JSON.parse(readFileSync(join(path, "settings.json"), "utf8")).security.auth.selectedType).toBe("oauth-personal");
        expect(readFileSync(join(path, "policies", "local.toml"), "utf8")).toBe('decision = "deny"');
        writeFileSync(auth, id);
        writeFileSync(join(path, "projects.json"), id, { flag: "wx" });
        if (id === "g-throw") throw new Error("runner crashed");
        return GEMINI_OK;
      },
    });
    const results = await Promise.allSettled([launch("g-ok").finally(release), launch("g-throw").finally(release)]);
    expect(new Set(paths).size).toBe(2);
    expect(results[0]).toMatchObject({ status: "fulfilled", value: { kind: "ran" } });
    expect(results[1]).toMatchObject({ status: "rejected", reason: new Error("runner crashed") });
    for (const path of paths) expect(existsSync(path)).toBe(false);
    expect(readFileSync(join(source, "oauth_creds.json"), "utf8")).toBe("fixture");
    expect(readFileSync(join(source, "projects.json"), "utf8")).toBe("original");
  });

  test("Gemini leaves cached OAuth out of keyed runs and never copies it around a read denial", async () => {
    fakeGemini("0.57.0");
    setAuthMode("gemini", "api-key", providerHome);
    const path = join(realpathSync(providerHome), ".gemini", "oauth_creds.json");
    mkdirSync(dirname(path));
    writeFileSync(path, "fixture");
    mkdirSync(join(dir, ".gemini"));
    seedGeminiSignIn(dir, providerHome, false, []);
    expect(() => seedGeminiSignIn(dir, providerHome, true, [path])).toThrow();
    expect(existsSync(join(dir, ".gemini", "oauth_creds.json"))).toBe(false);
    writeFileSync(join(dirname(path), "google_accounts.json"), "fixture");
    await invokeRan(store, geminiRun("keyed"), GEMINI, ASK, {
      runner: async (_file, _args, options) => {
        const folder = command.resolveChildEnv(options!)!["GEMINI_DIR"]!;
        expect(readdirSync(folder)).not.toContain("oauth_creds.json");
        expect(readdirSync(folder)).not.toContain("google_accounts.json");
        return GEMINI_OK;
      },
    });
  });

  test.each(["file", "malformed header"])("Gemini recovery carries only the task's recorded chat past a %s", async damage => {
    const root = join(realpathSync(dir), "run-hosts");
    const id = geminiRun("g-lost");
    const other = geminiRun("g-live");
    const session = "22222222-1111-4444-8888-111111111111";
    const chat = join(".gemini", "tmp", "project", "chats", "session-2026-01-01T00-00-22222222.jsonl");
    const launches = Array.from({ length: 3 }, () => geminiLaunch(projectTools.noToolsArgs("gemini")));
    const open = (run: number, index: number) => prepareGeminiHome(store, root, run, realpathSync(launches[index]!.privateDir!), session, index !== 0);
    const damageEntry = (source: string) => {
      const chats = join(source, "another", "chats");
      mkdirSync(dirname(chats), { recursive: true });
      if (damage === "file") writeFileSync(chats, "");
      else {
        mkdirSync(chats);
        writeFileSync(join(chats, "session-2025-12-31T00-00-22222222.jsonl"), "{broken\n");
      }
    };
    try {
      const lost = open(id, 0);
      damageEntry(join(lost.dir, ".gemini", "tmp"));
      mkdirSync(dirname(join(lost.dir, chat)), { recursive: true });
      writeFileSync(join(lost.dir, chat), JSON.stringify({ sessionId: session }) + "\n");
      writeFileSync(join(lost.dir, ".gemini", "oauth_creds.json"), "changed");
      keepGeminiChat(lost);
      const sibling = open(other, 1);
      expect(existsSync(join(sibling.dir, chat))).toBe(false);
      await pruneGeminiHomes(store, root, T0);
      expect(existsSync(lost.dir)).toBe(true);
      store.finishRun(id, { outcome: "interrupted", now: T0 });
      await pruneGeminiHomes(store, root, T0);
      expect(existsSync(lost.dir)).toBe(false);
      expect(existsSync(sibling.dir)).toBe(true);
      damageEntry(lost.keepTo!);
      const next = open(id, 2);
      expect(readFileSync(join(next.dir, chat), "utf8")).toContain(session);
      expect(existsSync(join(next.dir, ".gemini", "oauth_creds.json"))).toBe(false);
    } finally { for (const launch of launches) launch.cleanup(); }
  });

  test("Gemini keeps an external task's chat through its live run and claim, then prunes it", async () => {
    const root = join(realpathSync(dir), "run-hosts");
    const id = geminiRun("external");
    const run = store.getRun(id)!;
    store.handle.prepare("UPDATE task_ref SET backend='external' WHERE id=?").run(run.taskRef);
    const launch = geminiLaunch(projectTools.noToolsArgs("gemini"));
    try {
      const home = prepareGeminiHome(store, root, id, realpathSync(launch.privateDir!), "session", false);
      mkdirSync(home.keepTo!);
      await pruneGeminiHomes(store, root, T0);
      expect(existsSync(home.keepTo!)).toBe(true);
      store.finishRun(id, { outcome: "failed", now: T0 });
      await pruneGeminiHomes(store, root, T0);
      expect(existsSync(home.keepTo!)).toBe(true);
      release(store, run.leaseId, T0);
      await pruneGeminiHomes(store, root, T0);
      expect(existsSync(home.keepTo!)).toBe(false);
    } finally { launch.cleanup(); }
  });

  test("Gemini refuses a redirected sign-in before spawn", async () => {
    fakeGemini("0.57.0");
    setAuthMode("gemini", "subscription", providerHome);
    mkdirSync(join(providerHome, ".gemini"));
    symlinkSync(join(dir, "gemini"), join(providerHome, ".gemini", "oauth_creds.json"));
    const id = geminiRun("g-link");
    const result = await invokeAgent(store, id, GEMINI, ASK, { runner: async () => OK });
    expect(result).toMatchObject({ kind: "refused", reason: "containment" });
    expect(store.getRun(id)?.providerStartedAt).toBeNull();
  });

  test("a tool Gemini's policy refused fails the run on exit 0, naming the tool; stderr's refusal line does too", async () => {
    fakeGemini("0.57.0");
    const success = JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 5, output_tokens: 5 } });
    const init = JSON.stringify({ type: "init", session_id: "s-d1", model: "m" });
    const structural = await invokeAgent(store, geminiRun("g-d1"), GEMINI, ASK, {
      runner: async () => ({ ...OK, stdout: [init, JSON.stringify({ type: "toolroll.denied", tools: ["run_shell_command"] }), success].join("\n") }),
    });
    expect(structural).toMatchObject({ kind: "refused", reason: "tool-denied", diagnostic: expect.stringContaining('"run_shell_command"') });
    const fromStderr = await invokeAgent(store, geminiRun("g-d2"), GEMINI, ASK, {
      runner: async () => ({ ...OK, stdout: [JSON.stringify({ type: "init", session_id: "s-d2", model: "m" }), success].join("\n"), stderr: 'Tool execution for "write_file" denied by policy.\n' }),
    });
    expect(fromStderr).toMatchObject({ kind: "refused", reason: "tool-denied", diagnostic: expect.stringContaining('"write_file"') });
    // Exiting 1 instead changes nothing: the blocked tool is still what ended it.
    const exitedOne = await invokeAgent(store, geminiRun("g-d3"), GEMINI, ASK, {
      runner: async () => ({ ...OK, code: 1, stdout: [JSON.stringify({ type: "init", session_id: "s-d3", model: "m" }), JSON.stringify({ type: "toolroll.denied", tools: ["run_shell_command"] })].join("\n") }),
    });
    expect(exitedOne).toMatchObject({ kind: "refused", reason: "tool-denied" });
    // An event too large to read (it may have been a refusal) on exit 1 is refused too: no repair takes its handoff.
    const unread = await invokeAgent(store, geminiRun("g-d4"), GEMINI, ASK, {
      runner: async () => ({ ...OK, code: 1, stdout: [JSON.stringify({ type: "init", session_id: "s-d4", model: "m" }), JSON.stringify({ type: "result", status: "standing-orders-stream-event-overflow", error: { message: "too large" } })].join("\n") }),
    });
    expect(unread).toMatchObject({ kind: "refused", reason: "provider-protocol" });
  });

  test("out of range: refused as a VALUE, version stamped, provider_started_at honestly NULL", async () => {
    fakeGemini("0.58.9");
    const runId = geminiRun("g-1");
    const result = await invokeAgent(store, runId, GEMINI, ASK, { runner: async () => OK });
    expect(result).toMatchObject({ kind: "refused", reason: "provider-unattested", providerVersion: "0.58.9" });
    const run = store.getRun(runId);
    expect(run?.providerVersion).toBe("0.58.9");
    expect(run?.providerStartedAt).toBeNull();
  });

  test("in range: the version rides the SAME pre-spawn durable write as the start stamp", async () => {
    fakeGemini("0.57.0");
    const runId = geminiRun("g-2");
    let stampedAtSpawn: { version: string | null; started: string | null } | null = null;
    const stream = [
      JSON.stringify({ type: "init", session_id: "s-1", model: "m" }),
      JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 5, output_tokens: 5 } }),
    ].join("\n");
    const result = await invokeAgent(store, runId, GEMINI, ASK, {
      runner: async () => {
        const run = store.getRun(runId);
        stampedAtSpawn = { version: run?.providerVersion ?? null, started: run?.providerStartedAt ?? null };
        return { ...OK, stdout: stream };
      },
    });
    expect(result.kind).toBe("ran");
    expect(stampedAtSpawn).toMatchObject({ version: "0.57.0" });
    expect((stampedAtSpawn as unknown as { started: string | null }).started).not.toBeNull();
  });

  test("the terminal contract: exit 0 without the success terminal is provider-protocol, never a build", async () => {
    fakeGemini("0.57.0");
    const truncated = geminiRun("g-3");
    const initOnly = JSON.stringify({ type: "init", session_id: "s-1", model: "m" });
    const result = await invokeAgent(store, truncated, GEMINI, ASK, {
      runner: async () => ({ ...OK, stdout: initOnly }),
    });
    expect(result).toMatchObject({ kind: "refused", reason: "provider-protocol" });
    expect((result as { diagnostic: string }).diagnostic).toContain("success terminal");

    const dead = geminiRun("g-4");
    const noInit = await invokeAgent(store, dead, GEMINI, ASK, { runner: async () => OK });
    expect(noInit).toMatchObject({ kind: "refused", reason: "provider-protocol" });
    expect((noInit as { diagnostic: string }).diagnostic).toContain("initializing");
  });

  test("exit 0 with an error-status terminal: refused, and the spend was still recorded", async () => {
    fakeGemini("0.57.0");
    const runId = geminiRun("g-5");
    const stream = [
      JSON.stringify({ type: "init", session_id: "s-1", model: "m" }),
      JSON.stringify({ type: "result", status: "error", error: { type: "X", message: "invalid stream" }, stats: { input_tokens: 7, output_tokens: 3 } }),
    ].join("\n");
    const result = await invokeAgent(store, runId, GEMINI, ASK, { runner: async () => ({ ...OK, stdout: stream }) });
    expect(result).toMatchObject({ kind: "refused", reason: "provider-protocol" });
    expect(store.getRun(runId)).toMatchObject({ tokensIn: 7, tokensOut: 3 });
  });

  test("a nonzero exit keeps today's classification road — the contract gates only believed successes", async () => {
    fakeGemini("0.57.0");
    const runId = geminiRun("g-6");
    const result = await invokeAgent(store, runId, GEMINI, ASK, {
      runner: async () => ({ ...OK, code: 41, stderr: "set an auth method" }),
    });
    expect(result.kind).toBe("ran");
    expect((result as { outcome: { initFailed: boolean } }).outcome.initFailed).toBe(true);
  });

  test("minted identity: stamped before spawn, and the init echo must MATCH it", async () => {
    fakeGemini("0.57.0");
    const runId = geminiRun("g-7");
    const minted = "11111111-2222-4333-8444-555555555555";
    let sessionAtSpawn: string | null = null;
    const wrong = [
      JSON.stringify({ type: "init", session_id: "not-the-minted-one", model: "m" }),
      JSON.stringify({ type: "result", status: "success" }),
    ].join("\n");
    const result = await invokeAgent(store, runId, GEMINI, { ...ASK, startSessionId: minted }, {
      runner: async () => {
        sessionAtSpawn = store.getRun(runId)?.sessionId ?? null;
        return { ...OK, stdout: wrong };
      },
    });
    expect(sessionAtSpawn).toBe(minted);
    expect(result).toMatchObject({ kind: "refused", reason: "provider-protocol" });
    expect((result as { diagnostic: string }).diagnostic).toContain("different");

    const silent = geminiRun("g-8");
    const noId = [
      JSON.stringify({ type: "init", model: "m" }),
      JSON.stringify({ type: "result", status: "success" }),
    ].join("\n");
    const absent = await invokeAgent(store, silent, GEMINI, { ...ASK, startSessionId: minted }, {
      runner: async () => ({ ...OK, stdout: noId }),
    });
    expect(absent).toMatchObject({ kind: "refused", reason: "provider-protocol" });
    expect((absent as { diagnostic: string }).diagnostic).toContain("without announcing");

    const honest = geminiRun("g-9");
    const echoed = [
      JSON.stringify({ type: "init", session_id: minted, model: "m" }),
      JSON.stringify({ type: "result", status: "success" }),
    ].join("\n");
    const good = await invokeAgent(store, honest, GEMINI, { ...ASK, startSessionId: minted }, {
      runner: async () => ({ ...OK, stdout: echoed }),
    });
    expect(good.kind).toBe("ran");
  });

  test("conflicting Gemini init ids are provider-protocol even when the first echoes the minted identity", async () => {
    fakeGemini("0.57.0");
    const runId = geminiRun("g-conflicting-init");
    const minted = "11111111-2222-4333-8444-555555555555";
    const stream = [
      JSON.stringify({ type: "init", session_id: minted, model: "m" }),
      JSON.stringify({ type: "init", session_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", model: "m" }),
      JSON.stringify({ type: "synthetic_message", content: "done" }),
      JSON.stringify({ type: "result", status: "success", stats: { input_tokens: 13, output_tokens: 2 } }),
    ].join("\n");

    const result = await invokeAgent(store, runId, GEMINI, { ...ASK, startSessionId: minted }, {
      runner: async () => ({ ...OK, stdout: stream }),
    });

    expect(result).toMatchObject({
      kind: "refused",
      reason: "provider-protocol",
      diagnostic: expect.stringMatching(/conflicting init session ids/),
      finalMessage: "done",
    });
    // The spend and plane-minted identity remain auditable, but neither
    // contradictory provider id becomes resumable authority.
    expect(store.getRun(runId)).toMatchObject({ sessionId: minted, tokensIn: 13, tokensOut: 2 });
  });

  test("tier-1 spawns never probe: claude runs with NO gemini on PATH at all", async () => {
    process.env["PATH"] = dir; // gemini absent, everything absent
    store.createTask({ id: "c-1", title: "w" }, T0);
    const runId = store.startRun({
      taskRef: claimTask(store, "c-1", "lease-c1"), leaseId: "lease-c1", runner: "builder-1",
      branch: "b", worktree: "/w", ...bareLegacy("build", "claude", null), now: T0,
    });
    const result = await invokeAgent(store, runId, CLAUDE, ASK, { runner: async () => OK });
    expect(result.kind).toBe("ran");
  });
});

describe("the terminal-class stamp (E2): honest disposal", () => {
  let store: Store;
  beforeEach(() => {
    store = openStore(":memory:");
    registerBuilder(store);
  });
  afterEach(() => store.close());

  const codexRunFor = (id: string) => {
    store.createTask({ id, title: "w" }, T0);
    return store.startRun({
      taskRef: claimTask(store, id, `lease-${id}`), leaseId: `lease-${id}`, runner: "builder-1",
      branch: "b", worktree: "/w", provider: "codex", ...bareLegacy("build", "codex", null), now: T0,
    });
  };

  test("EVERY ran attempt is stamped with an auth mode and a terminal class", async () => {
    const id = codexRunFor("e2-ok");
    const jsonl = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "fine" } });
    await invokeRan(store, id, { provider: "codex", model: null }, ASK, { runner: async () => ({ ...OK, stdout: jsonl }) });
    // Codex defaults to the subscription; a clean turn carries NO structural
    // failure terminal, so it classifies 'unknown'.
    expect(store.getRun(id)).toMatchObject({ authMode: "subscription", terminalClass: "unknown" });
  });

  test("a codex FAILED turn naming a usage limit is never exhausted on its words — only a usage reading says so", async () => {
    const id = codexRunFor("e2-fail");
    // A structural failure terminal (turn.failed) shaped exactly like a real
    // usage-limit message: an ordinary failure, nothing switches provider.
    const jsonl = [
      JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "You've hit your usage limit." } }),
      JSON.stringify({ type: "turn.failed", error: { message: "You've hit your usage limit. Try again later." } }),
    ].join("\n");
    await invokeRan(store, id, { provider: "codex", model: null }, ASK, {
      runner: async () => ({ ...OK, code: 1, stdout: jsonl, stderr: "usage limit" }),
    });
    const run = store.getRun(id);
    expect(run?.terminalClass).toBe("transient-throttle");
    expect(run?.terminalClass).not.toBe("usage-exhausted");
    expect(run?.terminalClass).not.toBe("credits-depleted");
  });

  test("Codex turn.failed plus exit 0 is provider-protocol, never a successful result", async () => {
    const id = codexRunFor("e2-zero-fail");
    const jsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "codex-failed-session" }),
      JSON.stringify({ type: "turn.failed", error: { message: "the model turn failed", type: "turn_failed" } }),
    ].join("\n");
    const result = await invokeAgent(store, id, { provider: "codex", model: null }, ASK, {
      runner: async () => ({ ...OK, stdout: jsonl }),
    });
    expect(result).toMatchObject({ kind: "refused", reason: "provider-protocol" });
    expect(store.getRun(id)).toMatchObject({ sessionId: "codex-failed-session", terminalClass: "not-exhausted" });
  });

  test("a refused-before-spawn attempt is NEVER classified — no process ran, terminal_class stays NULL", async () => {
    // A gemini out-of-range attestation refuses before any spawn: no
    // envelope, so no honest classification is possible.
    const dir = mkdtempSync(join(tmpdir(), "e2-attest-"));
    writeFileSync(join(dir, "gemini"), "#!/bin/sh\necho 0.1.0\n");
    chmodSync(join(dir, "gemini"), 0o755);
    const savedPath = process.env["PATH"];
    process.env["PATH"] = dir;
    resetAttestationCache();
    try {
      store.createTask({ id: "e2-refused", title: "w" }, T0);
      const id = store.startRun({
        taskRef: claimTask(store, "e2-refused", "lease-e2r"), leaseId: "lease-e2r", runner: "builder-1",
        branch: "b", worktree: "/w", provider: "gemini", ...bareLegacy("build", "gemini", null), now: T0,
      });
      const result = await invokeAgent(store, id, { provider: "gemini" as const, model: null }, ASK, { runner: async () => OK });
      expect(result.kind).toBe("refused");
      expect(store.getRun(id)?.terminalClass ?? null).toBeNull();
    } finally {
      process.env["PATH"] = savedPath;
      resetAttestationCache();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the architecture rule", () => {
  /**
   * The zero-token invariant is only enforceable if there is exactly one
   * place that can start an LLM. Provider IDS are ordinary words that
   * legitimately appear in config, schema, and UI — so the boundary is
   * asserted on IMPORTS, not string literals (Codex provider review, Q1):
   * only invoke.ts may import the registry's spawning surface, and only
   * builder/planner/scout may import the gateway itself. The retired
   * reviewer must remain unable to spend.
   */
  test("only the gateway imports the spawning surface; only builder, planner, scout, the one build review and the ACP check spend", () => {
    const src = join(process.cwd(), "src");
    const spawners: string[] = [];
    const invokers: string[] = [];
    for (const name of readdirSync(src)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      const text = readFileSync(join(src, name), "utf8");
      // Actual identifier nodes include imports and calls, with either quote style. Policy manifests can name a
      // function in string data without acquiring authority to call it; comments and strings are not identifiers.
      const identifiers = new Set<string>();
      const visit = (node: ts.Node): void => { if (ts.isIdentifier(node)) identifiers.add(node.text); ts.forEachChild(node, visit); };
      visit(ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true));
      if (name !== "invoke.ts" && name !== "provider.ts" && identifiers.has("adapterFor")) {
        spawners.push(name);
      }
      if (name !== "invoke.ts" && identifiers.has("invokeAgent")) {
        invokers.push(name);
      }
    }
    expect(spawners).toEqual([]);
    // build-review.ts: the one automatic read-only review per build, admitted through admitReview's run and budget.
    // acp-check.ts: an ACP agent's conformance check, admitted only by its consumed check-request step.
    expect(invokers.sort()).toEqual(["acp-check.ts", "build-review.ts", "builder.ts", "planner.ts", "scout.ts"]);
  });
});


describe("checkout Git preflight", () => {
  afterEach(() => { vi.resetAllMocks(); vi.restoreAllMocks(); resetAttestationCache(); });

  function bindCheckout(store: Store, tree: string) {
    const repo = join(providerHome, "repository");
    mkdirSync(repo);
    for (const args of [["init", "-q"], ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "fixture"], ["worktree", "add", "-qb", "probe", tree]]) {
      const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
    }
    store.saveWorktree({ path: tree, repo, branch: "probe", runner: null, taskRef: null, createdAt: T0.toISOString(), leasedAt: null, releasedAt: null, verified: true });
    return repo;
  }

  test.each([[], ["~/.gemini"], ["~/.gemini/oauth_creds.json"]].map(readDeny => ({ readDeny })))(
    "Gemini launches past a stuck cleanup marker while respecting explicit denies $readDeny", async ({ readDeny }) => {
      const store = openStore(join(providerHome, "orders.db"));
      const tree = join(providerHome, "checkout");
      const old = geminiLaunch(projectTools.noToolsArgs("gemini"));
      const saved = process.env["PATH"];
      try {
        bindCheckout(store, tree);
        registerBuilder(store);
        store.createTask({ id: "probe", title: "probe" }, T0);
        const taskRef = claimTask(store, "probe", "probe-lease");
        const start = () => store.startRun({ taskRef, leaseId: "probe-lease", runner: RUNNER,
          branch: "probe", worktree: tree, provider: "gemini", ...bareLegacy("build", "gemini"), now: T0 });
        const prior = start();
        const home = prepareGeminiHome(store, join(realpathSync(providerHome), "run-hosts"), prior, realpathSync(old.privateDir!), null, false);
        store.finishRun(prior, { outcome: "interrupted", now: T0 });
        if (!readDeny.length) {
          rmSync(home.marker!);
          mkdirSync(home.marker!); // A directory cannot be unlinked as a file.
        }
        setAuthMode("gemini", "subscription", providerHome);
        mkdirSync(join(providerHome, ".gemini"));
        writeFileSync(join(providerHome, ".gemini", "oauth_creds.json"), "fixture");
        writeFileSync(join(providerHome, "gemini"), "#!/bin/sh\necho 0.57.0\n", { mode: 0o755 });
        process.env["PATH"] = `${providerHome}:${saved}`;
        const id = start();
        const result = await invokeAgent(store, id, { provider: "gemini", model: null }, ASK, {
          cwd: tree, sandbox: { policy: 1, readDeny, machLookup: [] },
          ...(process.platform === "win32" ? { network: { via: [] } } : {}),
          runner: async (_file, _args, options) => {
            const folder = command.resolveChildEnv(options!)!["GEMINI_DIR"]!;
            expect(readFileSync(join(folder, "oauth_creds.json"), "utf8")).toBe("fixture");
            return GEMINI_OK;
          },
        });
        expect(result, result.kind === "refused" ? result.diagnostic ?? result.reason : undefined)
          .toMatchObject(readDeny.length ? { kind: "refused", reason: "containment" } : { kind: "ran" });
        if (readDeny.length) {
          if (process.platform !== "win32") expect(result).toMatchObject({ diagnostic: APPROVE_AGAIN });
          expect(store.getRun(id)?.providerStartedAt).toBeNull();
        }
      } finally { process.env["PATH"] = saved; old.cleanup(); store.close(); }
    });

  test("the attempt pins its fence: stamped on the run, and a tool server started late gets the launch's decisions, not a setting changed meanwhile (C11)", async () => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    bindCheckout(store, tree);
    let broker: { unwrapped?: () => string | null; wrap?: () => unknown } = {};
    vi.mocked(projectTools.prepareRunTools).mockImplementation(async (_store, _run, _provider, options) => {
      broker = options.broker as typeof broker;
      return { argv: [], env: {}, omitEnv: [], cleanup: () => undefined };
    });
    try {
      registerBuilder(store);
      if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      await invokeAgent(store, runId, CLAUDE, ASK, { runner: vi.fn(async () => OK), cwd: tree, sandbox: { policy: 2, readDeny: [], machLookup: [] } });
      expect(store.runFence(runId)).toMatchObject({ engine: "Toolroll guard", digest: expect.stringMatching(/^[0-9a-f]{32}$/) });
      expect(store.runFence(runId)).not.toHaveProperty("policy");
      // Unconfined agents were refused when it launched: a server started later is refused that way too, however the
      // setting changes meanwhile.
      const before = broker.unwrapped?.() ?? null;
      store.setUnfencedAgentsAllowed(true, "alex", T0);
      expect(broker.unwrapped?.() ?? null).toBe(before);
      expect(before).toBe("Protection for Toolroll’s files is unavailable, so nothing started.");
    } finally { store.close(); }
  });

  test("a build with sealed read limits needs approval again unless Windows can enforce them", async () => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    const repo = bindCheckout(store, tree);
    try {
      registerBuilder(store);
      if (!addApprover(store, "alex", T0).ok) throw new Error("bootstrap");
      store.setAccountProjects("alex", [repo], "alex", T0);
      store.setProjectSandbox(repo, { readDeny: ["~/.aws"], machLookup: [] }, "alex", T0);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      vi.mocked(fencing.fenceFor).mockClear();
      const runner = vi.fn(async () => OK);
      const result = await invokeAgent(store, runId, CLAUDE, ASK, { runner, cwd: tree, sandbox: { policy: 2, readDeny: ["~/.ssh"], machLookup: [] } });
      if (process.platform === "win32") {
        expect(fencing.fenceFor).toHaveBeenCalledWith("build", expect.objectContaining({ readDeny: [join(providerHome, ".ssh"), join(providerHome, ".aws")] }));
      } else {
        expect(result).toEqual({ kind: "refused", reason: "containment", diagnostic: APPROVE_AGAIN, providerVersion: null });
        expect(runner).not.toHaveBeenCalled();
        expect(fencing.fenceFor).not.toHaveBeenCalled();
        expect(store.getRun(runId)?.providerStartedAt).toBeNull();
        expect(store.runFence(runId)).toBeNull();
      }
    } finally { store.close(); }
  });

  test("a build's project skills are granted file by file; a skill file changed since it was written is not granted, and the run says so", async () => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    bindCheckout(store, tree);
    const { manifest } = materializeProjectSkills({ version: 1, revision: 1, identity: "fixture", inheritedFrom: null, test: false, packages: [{ name: "copy", description: "Copy rules", sha: "a".repeat(64), requirements: [], warnings: [],
      files: [{ path: "SKILL.md", base64: Buffer.from("SKILL-CANARY").toString("base64") }, { path: "references/style.md", base64: Buffer.from("STYLE").toString("base64") }] }] } as never, join(providerHome, ".toolroll", "evidence"), "1");
    try {
      registerBuilder(store);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      vi.mocked(fencing.fenceFor).mockClear();
      await invokeAgent(store, runId, CLAUDE, ASK, { runner: vi.fn(async () => OK), cwd: tree, skills: { root: join(providerHome, ".toolroll", "evidence"), manifest } });
      const files = manifest!.files.map(one => one.path);
      expect(fencing.fenceFor).toHaveBeenCalledWith("build", expect.objectContaining({ exactFiles: files }));
      const granted = vi.mocked(fencing.fenceFor).mock.results[0]!.value as ReturnType<typeof realFenceFor>;
      expect(granted.fenceGrants.exactFiles).toEqual(expect.arrayContaining(files));
      // Read-only, and never the folder they are in.
      expect(granted.fenceGrants.readOnly).toEqual(expect.arrayContaining(files));
      expect(granted.fenceGrants.readable).not.toContain(manifest!.directory);
      expect(store.notesForRun(runId)).toEqual([]);

      chmodSync(files[0]!, 0o600);
      writeFileSync(files[0]!, "SWAPPED");
      store.finishRun(runId, { outcome: "failed", reason: "agent", now: T0 });
      const next = store.startRun({ taskRef: store.getRun(runId)!.taskRef, leaseId: "probe-lease", runner: RUNNER, branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      vi.mocked(fencing.fenceFor).mockClear();
      await invokeAgent(store, next, CLAUDE, ASK, { runner: vi.fn(async () => OK), cwd: tree, skills: { root: join(providerHome, ".toolroll", "evidence"), manifest } });
      expect(fencing.fenceFor).toHaveBeenCalledWith("build", expect.objectContaining({ exactFiles: [] }));
      expect(store.notesForRun(next).map(one => one.note)).toEqual(["Project skills weren't shared with the agent: A skill file changed after Toolroll prepared it."]);
    } finally { store.close(); }
  });

  test.each(["ssh", "state", "database"])("changed %s pointer refuses before provider stamp or spawn", async target => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    bindCheckout(store, tree);
    const pointer = target === "ssh" ? join(providerHome, ".ssh", "x") : target === "state" ? join(providerHome, ".toolroll", ".git", "worktrees", "x") : join(providerHome, "orders.db");
    writeFileSync(join(tree, ".git"), `gitdir: ${pointer}\n`);
    try {
      registerBuilder(store);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      const runner = vi.fn(async () => OK);
      const result = await invokeAgent(store, runId, CLAUDE, ASK, { runner, cwd: tree });
      expect(result).toMatchObject({ kind: "refused", reason: "containment", diagnostic: expect.stringContaining("The checkout's Git pointer was changed") });
      expect(runner).not.toHaveBeenCalled();
      expect(store.getRun(runId)?.providerStartedAt).toBeNull();
    } finally { store.close(); }
  });

  test.each([
    { provider: "claude", macos: true }, { provider: "codex", macos: true }, { provider: "gemini", macos: true },
    // A real native launch without a guard must stop before any checkout probe.
    { provider: "codex", macos: false },
  ] as const)("$provider (macOS sandbox: $macos) checks the completed fence before stamping or starting, and cleans refused launches", async ({ provider, macos }) => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    const blocked = join(providerHome, "main", ".git");
    const privateDir = join(providerHome, "so-tools-fixture");
    for (const path of [tree, blocked, privateDir]) mkdirSync(path, { recursive: true });
    bindCheckout(store, tree);
    const cleanup = vi.fn(() => rmSync(privateDir, { recursive: true, force: true }));
    vi.mocked(projectTools.prepareRunTools).mockResolvedValue({ argv: [], env: { FENCE_FIXTURE: "same" }, omitEnv: [], privateDir, cleanup });
    fenceOnly([blocked]);
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(macos);
    vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);
    const binary = join(providerHome, "gemini");
    writeFileSync(binary, "#!/bin/sh\necho 0.57.0\n");
    chmodSync(binary, 0o755);
    const savedPath = process.env["PATH"];
    process.env["PATH"] = `${providerHome}:${savedPath ?? ""}`;
    resetAttestationCache();
    try {
      registerBuilder(store);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build", provider), now: T0 });
      const runner = vi.fn(async () => OK);
      const calls: { file: string; args: readonly string[]; options: RunOptions }[] = [];
      vi.mocked(command.run).mockImplementation(async (file, args, options = {}) => {
        expect(store.getRun(runId)?.providerStartedAt).toBeNull();
        calls.push({ file, args, options });
        return calls.length !== 2 ? OK : { ...OK, code: 128, stderr: `denied ${blocked}` };
      });
      const missingGuard = !macos && process.platform !== "win32";
      const result = await invokeAgent(store, runId, { provider, model: null }, ASK, {
        ...(missingGuard ? {} : { runner }), cwd: tree, env: { PROBE_MARKER: "same" }, omitEnv: ["UNWANTED"],
      });
      expect(result).toMatchObject({ kind: "refused", reason: "containment" });
      if (result.kind !== "refused") throw new Error("expected refusal");
      expect(runner).not.toHaveBeenCalled();
      expect(store.getRun(runId)?.providerStartedAt).toBeNull();
      expect(cleanup).toHaveBeenCalledOnce();
      expect(existsSync(privateDir)).toBe(false);
      if (missingGuard) {
        expect(result.diagnostic).toBe(GUARD_REFUSAL);
        expect(store.runFence(runId)).toBeNull();
        expect(calls).toEqual([]);
      } else {
        expect(result.diagnostic?.split("\n")[0]).toBe("The build fence blocks this checkout's own Git data.");
        expect(result.diagnostic).toContain(blocked);
        expect(calls).toHaveLength(3);
        expect(calls[0]).toMatchObject({ file: "git", args: [...fencing.HARDENED_GIT_ARGS, "rev-parse", "HEAD"] });
        expect(calls[0]!.options.fence).toBeUndefined();
        expect(calls[1]!.options).toMatchObject({ cwd: tree, envAllowlist: [], omitEnv: expect.arrayContaining(["UNWANTED"]) });
        expect(calls[1]!.options.env).toBe(calls[0]!.options.env);
        const codexProfile = provider === "codex" && !macos;
        if (codexProfile) {
          expect(calls[1]!.file).toBe("codex");
          expect(calls[1]!.args[0]).toBe("sandbox");
          const policy = calls[1]!.args.join(" ");
          expect(policy).toContain(blocked);
          expect(policy).toContain(privateDir);
          const home = calls[1]!.options.env!["CODEX_HOME"]!;
          expect(policy).toContain(home);
          expect(existsSync(home)).toBe(false);
        } else {
          expect(calls[1]!.options.fence).toEqual([blocked]);
          expect(calls[1]!.options.fenceGrants).toBeDefined();
        }
        expect(calls[0]!.options.env).not.toHaveProperty("GIT_DIR");
        expect(calls[2]!.args.at(-1)).toBe(codexProfile ? "true" : undefined);
      }
    } finally { store.close(); process.env["PATH"] = savedPath; }
  });

  test("a fenced git probe whose sandbox never started is no proof the fence blocks git: the build still launches (agent-fence flake, Node 24 CI)", async () => {
    // CI run 46264206451: on Linux the probe's network relay (sandbox-runtime's ~600 ms socket wait) didn't come up
    // under load, the launch helper started nothing (exit 126), the next probe's sandbox did start, and the build was
    // refused as "the fence blocks this checkout's own Git data". Replayed here exactly, without timing.
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    const privateDir = join(providerHome, "so-tools-fixture");
    for (const path of [tree, privateDir]) mkdirSync(path, { recursive: true });
    bindCheckout(store, tree);
    vi.mocked(projectTools.prepareRunTools).mockResolvedValue({ argv: [], env: {}, omitEnv: [], privateDir, cleanup: () => rmSync(privateDir, { recursive: true, force: true }) });
    fenceOnly([join(providerHome, "denied")]);
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(true);
    try {
      registerBuilder(store);
      store.createTask({ id: "relay", title: "relay" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "relay", "relay-lease"), leaseId: "relay-lease", runner: RUNNER,
        branch: "relay", worktree: tree, ...bareLegacy("build", "claude"), now: T0 });
      const runner = vi.fn(async () => OK);
      const calls: RunOptions[] = [];
      vi.mocked(command.run).mockImplementation(async (_file, _args, options = {}) => {
        calls.push(options);
        return calls.length !== 2 ? OK : { ...OK, code: 126, stderr: "toolroll sandbox: nothing was started: Failed to create bridge sockets after 5 attempts\n" };
      });
      const result = await invokeAgent(store, runId, { provider: "claude", model: null }, ASK, { runner, cwd: tree });
      expect(result.kind).toBe("ran");
      expect(runner).toHaveBeenCalledOnce();
      // The probes ran under the launch's file fence without its network: no relay to set up for a question about files.
      for (const probe of calls.slice(1, 3)) expect(probe.fenceGrants).not.toHaveProperty("network");
    } finally { store.close(); }
  });

  test("without the OS wrapper a large Claude fence stays inline: no settings file whose write deny nothing would enforce", async () => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout-bare");
    const privateDir = join(providerHome, "so-tools-bare");
    for (const path of [tree, privateDir]) mkdirSync(path, { recursive: true });
    bindCheckout(store, tree);
    vi.mocked(projectTools.prepareRunTools).mockResolvedValue({ argv: [], env: {}, omitEnv: [], privateDir, cleanup: () => rmSync(privateDir, { recursive: true, force: true }) });
    const siblings = Array.from({ length: 1000 }, (_, n) => join(providerHome, "worktrees", "project", `toolroll-a-fairly-long-branch-name-${n}-0123abcd`));
    fenceOnly(siblings);
    // No OS wrapper on either platform (Linux CI has bubblewrap).
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(false);
    vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);
    vi.mocked(command.run).mockResolvedValue(OK);
    try {
      registerBuilder(store);
      store.createTask({ id: "bare", title: "bare" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "bare", "bare-lease"), leaseId: "bare-lease", runner: RUNNER,
        branch: "bare", worktree: tree, ...bareLegacy("build", "claude"), now: T0 });
      let settingsArg: string | null = null;
      let filesAtSpawn: string[] = [];
      const runner = vi.fn(async (_file: string, args: readonly string[]) => {
        settingsArg = args[args.indexOf("--settings") + 1] ?? null;
        filesAtSpawn = readdirSync(privateDir).filter(name => name.startsWith("settings-"));
        return OK;
      });
      await invokeAgent(store, runId, { provider: "claude", model: null }, ASK, { runner: runner as never, cwd: tree });
      if (settingsArg !== null) expect(String(settingsArg).trimStart().startsWith("{")).toBe(true);
      expect(filesAtSpawn).toEqual([]);
    } finally { store.close(); }
  });

  test("a large checkout pool stays out of Claude settings under the native guard", async () => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    const privateDir = join(providerHome, "so-tools-fixture");
    for (const path of [tree, privateDir]) mkdirSync(path, { recursive: true });
    bindCheckout(store, tree);
    vi.mocked(projectTools.prepareRunTools).mockResolvedValue({ argv: [], env: {}, omitEnv: [], privateDir, cleanup: () => rmSync(privateDir, { recursive: true, force: true }) });
    const ownDir = realpathSync(privateDir);
    const siblings = Array.from({ length: 1000 }, (_, n) => join(providerHome, "worktrees", "project", `toolroll-a-fairly-long-branch-name-${n}-0123abcd`));
    fenceOnly(siblings);
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(true);
    vi.mocked(command.run).mockResolvedValue(OK);
    try {
      registerBuilder(store);
      store.createTask({ id: "big", title: "big" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "big", "big-lease"), leaseId: "big-lease", runner: RUNNER,
        branch: "big", worktree: tree, ...bareLegacy("build", "claude"), now: T0 });
      const runner = vi.fn(async (_file: string, args: readonly string[], options?: RunOptions) => {
        expect(args.reduce((sum, one) => sum + one.length + 1, 0)).toBeLessThan(200 * 1024);
        expect(args).toContain("--settings");
        expect(args[args.indexOf("--settings") + 1]).toBe('{"autoMemoryEnabled":false}');
        expect(readdirSync(ownDir).filter(name => name.startsWith("settings-"))).toEqual([]);
        expect(options?.confinement).toBe("required");
        expect(options?.fence).toEqual(siblings);
        expect(options?.fenceGrants?.guard).toMatchObject({ databaseFile: store.databaseFile(), checkout: tree, runFolders: { own: ownDir } });
        return OK;
      });
      expect((await invokeAgent(store, runId, { provider: "claude", model: null }, ASK, { runner, cwd: tree })).kind).toBe("ran");
      expect(runner).toHaveBeenCalledOnce();
      expect(existsSync(ownDir)).toBe(false);
    } finally { store.close(); }
  });

  test.each([
    [{ code: 128, stderr: "fatal: not a git repository" }, { code: 0 }, true],
    [{ code: 126, stderr: "toolroll sandbox: nothing was started: the sandbox can't be made here" }, { code: 0 }, false],
    [{ code: 126, stderr: "bash: git: Permission denied" }, { code: 0 }, true],
    [{ code: 128, stderr: "fatal" }, { code: 126 }, false],
    [{ code: 0, stderr: "" }, { code: 0 }, false],
  ])("the git preflight's verdict: git %o, trivial %o -> blocks %s", (check, trivial, blocks) => {
    expect(fenceBlocksGit(check, trivial)).toBe(blocks);
  });

  test.each([
    { own: "with", macos: true, database: true, fence: "macos-sandbox" },
    { own: "without", macos: true, database: true, fence: "macos-sandbox" },
    { own: "with", macos: false, database: true, fence: process.platform === "win32" ? "claude-rules" : "none" },
    { own: "without", macos: false, database: false, fence: "none" },
  ] as const)("a build's tool containment is fixed before its tools or fence, the same $own a launch folder ($fence)", async ({ own, macos, database, fence }) => {
    const store = openStore(database ? join(providerHome, "orders.db") : ":memory:");
    const tree = join(providerHome, "checkout");
    bindCheckout(store, tree);
    const privateDir = join(providerHome, "so-tools-fixture");
    mkdirSync(privateDir, { recursive: true });
    fenceOnly([join(providerHome, "denied")]);
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(macos);
    vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);
    vi.mocked(command.run).mockResolvedValue(OK);
    vi.mocked(projectTools.prepareRunTools).mockImplementation(async () => {
      // Nothing of the fence exists yet: the decision can't have come from it, or from the launch's own folder.
      expect(fencing.fenceFor).not.toHaveBeenCalled();
      return { argv: [], env: {}, omitEnv: [], cleanup: () => undefined, ...(own === "with" ? { privateDir } : {}) };
    });
    try {
      registerBuilder(store);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      const result = await invokeAgent(store, runId, CLAUDE, ASK, { runner: vi.fn(async () => OK), cwd: tree });
      expect(result.kind).toBe("ran");
      expect(vi.mocked(projectTools.prepareRunTools).mock.calls[0]![3].containment).toEqual({ platform: process.platform, fence });
      expect(store.runFence(runId)).toMatchObject({ method: fence });
    } finally { store.close(); }
  });

  test.each([true, false])("a changed fence refuses exactly when project tools were prepared: %s", async hasTools => {
    const store = openStore(join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    bindCheckout(store, tree);
    const cleanup = vi.fn();
    mkdirSync(join(providerHome, "empty-config"));
    // The tools are prepared for the macOS sandbox, then the fence comes back empty: the run would have none.
    vi.mocked(projectTools.prepareRunTools).mockResolvedValue({ argv: [], env: {}, omitEnv: [], cleanup, privateDir: join(providerHome, "empty-config"), ...(hasTools ? { serverPids: () => [] } : {}) });
    fenceOnly([]);
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(true);
    try {
      registerBuilder(store);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      const runner = vi.fn(async () => OK);
      const result = await invokeAgent(store, runId, CLAUDE, ASK, { runner, cwd: tree });
      if (hasTools) expect(result).toMatchObject({ kind: "refused", reason: "containment", diagnostic: "The build’s access changed. Retry the task." });
      else expect(result.kind).toBe("ran");
      expect(vi.mocked(projectTools.prepareRunTools).mock.calls[0]![3].containment).toEqual({ platform: process.platform, fence: "macos-sandbox" });
      if (hasTools) {
        expect(runner).not.toHaveBeenCalled();
        expect(store.getRun(runId)?.providerStartedAt).toBeNull();
      } else expect(runner).toHaveBeenCalled();
      expect(cleanup).toHaveBeenCalledOnce();
    } finally { store.close(); }
  });

  test.each(["no-fence", "no-native-wrapper", "bad-control", "passes", "broken-sandbox"])("%s preserves ordinary launch behavior", async scenario => {
    const store = openStore(scenario === "no-fence" ? ":memory:" : join(providerHome, "orders.db"));
    const tree = join(providerHome, "checkout");
    bindCheckout(store, tree);
    fenceOnly([join(providerHome, "denied")]);
    vi.mocked(fencing.macosFenceAvailable).mockReturnValue(scenario !== "no-native-wrapper");
    vi.mocked(fencing.linuxFenceAvailable).mockReturnValue(false);
    try {
      registerBuilder(store);
      store.createTask({ id: "probe", title: "probe" }, T0);
      const runId = store.startRun({ taskRef: claimTask(store, "probe", "probe-lease"), leaseId: "probe-lease", runner: RUNNER,
        branch: "probe", worktree: tree, ...bareLegacy("build"), now: T0 });
      const probe = vi.mocked(command.run).mockImplementation(async () => {
        expect(store.getRun(runId)?.providerStartedAt).toBeNull();
        return { ...OK, code: scenario === "bad-control" || (scenario === "broken-sandbox" && probe.mock.calls.length > 1) ? 128 : 0 };
      });
      let launch: RunOptions | undefined;
      const runner = vi.fn(async (_file: string, _args: readonly string[], options?: RunOptions) => {
        launch = options;
        expect(store.getRun(runId)?.providerStartedAt).not.toBeNull();
        return OK;
      });
      const result = await invokeAgent(store, runId, CLAUDE, ASK, { runner, cwd: tree });
      expect(result.kind).toBe("ran");
      expect(runner).toHaveBeenCalledOnce();
      expect(probe).toHaveBeenCalledTimes((scenario === "no-fence" || scenario === "no-native-wrapper") ? 0 : scenario === "bad-control" ? 1 : scenario === "broken-sandbox" ? 3 : 2);
      if (scenario === "passes") {
        const checked = probe.mock.calls[1]![2]!;
        expect(checked.env).toEqual(fencing.checkoutGitEnv({ ...process.env, ...launch!.env }));
        expect(checked.envAllowlist).toEqual([]);
        expect(checked.omitEnv).toBe(launch!.omitEnv);
        expect(checked.cwd).toBe(launch!.cwd);
        expect(checked.fence).toBe(launch!.fence);
        // The launch's exact file fence; the network is left out of the probe (no relay to set up for a question about files).
        expect(checked.fenceGrants).toEqual(probeGrants(launch!.fenceGrants!));
        expect(checked.fenceGrants).not.toHaveProperty("network");
        expect(fencing.fenceFor).toHaveBeenCalledWith("build", expect.objectContaining({
          poolRoots: expect.arrayContaining([join(dirname(store.databaseFile()!), "worktrees")]),
        }));
      }
    } finally { store.close(); }
  });
});
