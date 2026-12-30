/**
 * Pi through the one spawning gateway (invoke.ts, pi-build.ts): admitted only on an exact provider/model it is signed in
 * to in its own folder, never with a dollar cap, never as metered work a hard budget holds, and billed as that sign-in
 * says. The launch keeps only listed variables (no model service's key rides in), and Pi's documented events, printed
 * by a stand-in inside the real OS fence where there is one, become the run's outcome. No real Pi runs.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { acquire } from "./claim.js";
import type { RunOptions } from "./exec.js";
import { invokeAgent } from "./invoke.js";
import { runPiStreamJsonl } from "./pi-build.js";
import { register } from "./runner.js";
import { openStore, type Store } from "./store.js";
import { GIVES_UP, savesGiveUp } from "../test/save-gives-up.js";

/** Runs while the gateway prepares the build's tools (after billing is read, before Pi's folder is made). */
const hooks = vi.hoisted(() => ({ duringTools: null as null | (() => void) }));
vi.mock("./project-tools.js", async importOriginal => {
  const real = await importOriginal<typeof import("./project-tools.js")>();
  return { ...real, prepareRunTools: async (...args: Parameters<typeof real.prepareRunTools>) => { hooks.duringTools?.(); return real.prepareRunTools(...args); } };
});

const T0 = new Date();
const RUNNER = "builder-1";
const MODEL = "anthropic/claude-sonnet-4-5";
const ASK = { phase: "build" as const, brief: "Write done.txt.", maxTurns: 1, permissionMode: "bypassPermissions", skipPermissions: true, resumeSession: null };
const STREAM = [
  { type: "session", version: 3, id: "pi-session-1", timestamp: T0.toISOString(), cwd: "/work" },
  { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "Done." }], provider: "anthropic", model: "claude-sonnet-4-5", stopReason: "stop", usage: { input: 120, output: 30, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { total: 0.5 } } } },
  { type: "agent_end", messages: [] },
].map(one => JSON.stringify(one)).join("\n");

let dir: string, home: string, worktree: string, script: string, store: Store, runId: number;
let calls: { file: string; args: readonly string[]; options: RunOptions }[];
let events: Record<string, unknown>[];
let seenAuth: unknown;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-gw-pi-")));
  home = join(dir, "home");
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hi\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  mkdirSync(join(dir, "state", "worktrees"), { recursive: true });
  worktree = join(dir, "state", "worktrees", "wt");
  git(repo, "worktree", "add", "-q", "-b", "task", worktree);
  script = join(dir, "fake-pi.mjs");
  writeFileSync(script, `process.stdout.write(${JSON.stringify(`${STREAM}\n`)});\nprocess.stdout.write(JSON.stringify({ type: "probe", key: process.env.ANTHROPIC_API_KEY ?? null, offline: process.env.PI_OFFLINE ?? null }) + "\\n");\n`);
  store = openStore(join(dir, "state", "state.db"));
  register(store, { name: RUNNER, host: "test", capacity: 9, repos: [repo], now: T0, newToken: () => `tok-${RUNNER}` });
  store.createTask({ id: "t-1", title: "w" }, T0);
  const ref = store.refFor("built-in", "t-1").id;
  store.placeTask(ref, repo);
  const took = acquire(store, ref, RUNNER, { now: T0, token: `tok-${RUNNER}`, newLeaseId: () => "lease-1", ttlMs: 10 * 365 * 24 * 3600 * 1000 });
  if (!took.ok) throw new Error(took.reason);
  store.saveWorktree({ path: worktree, repo, branch: "task", runner: RUNNER, taskRef: ref, createdAt: T0.toISOString(), leasedAt: T0.toISOString(), releasedAt: null, verified: true });
  runId = store.startRun({ taskRef: ref, leaseId: "lease-1", runner: RUNNER, branch: "task", worktree, route: { routeDigest: "legacy", phase: "build", provider: "pi", model: MODEL, chosen: "legacy" }, now: T0 });
  calls = [];
  events = [];
});
afterEach(() => { hooks.duringTools = null; vi.unstubAllEnvs(); store.close(); rmSync(dir, { recursive: true, force: true }); });

const signIn = (entry: Record<string, unknown>) => writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: entry }));
const OAUTH = { type: "oauth", access: "a", refresh: "r", expires: 1 };
/** The stand-in prints Pi's events through the real Pi runner, with the launch's own options (its fence among them). */
const run = (spec = { provider: "pi" as const, model: MODEL }, ask: { maxBudgetUsd?: number; phase?: "build" | "plan" | "review" | "repair" } = {}) =>
  invokeAgent(store, runId, spec, { ...ASK, ...ask }, {
    keyHome: home, idleTimeoutMs: 20_000, onStreamEvent: event => { events.push(event); },
    runner: (file, args, options = {}) => {
      calls.push({ file, args, options });
      const own = options.env?.["PI_CODING_AGENT_DIR"];
      seenAuth = own === undefined ? null : JSON.parse(readFileSync(join(own, "auth.json"), "utf8"));
      return runPiStreamJsonl(process.execPath, [script], options);
    },
  });

describe("Pi through the gateway", () => {
  test("on its plan's sign-in it builds: its own argv, only listed variables, the outcome read, billed as its plan", async () => {
    signIn(OAUTH);
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-ant-should-never-reach-pi");
    const result = await run();
    if (result.kind !== "ran") throw new Error(JSON.stringify(result));
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toBe("pi");
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["--mode", "json", "--no-extensions", "--no-mcp", "--no-approve", "--no-skills", "--no-prompt-templates", "--model", MODEL, "-p", "Write done.txt."]));
    expect(calls[0]!.args).not.toContain("--no-session");
    const options = calls[0]!.options;
    expect(options.envAllowlist).toEqual(expect.arrayContaining(["PATH", "HOME"]));
    expect(options.envAllowlist).not.toContain("ANTHROPIC_API_KEY");
    expect(options.env).toMatchObject({ PI_OFFLINE: "1" });
    expect(options.omitEnv).toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY"]));
    // Its own agent folder, a run folder holding the one sign-in its model uses, gone after the run.
    const own = options.env?.["PI_CODING_AGENT_DIR"];
    expect(own).toMatch(/\/so-pi-[^/]+$/);
    expect(seenAuth).toEqual({ anthropic: OAUTH });
    expect(existsSync(own!)).toBe(false);
    // What the stand-in saw: the offline setting, and no key, whatever Toolroll's own environment held.
    expect(result.outcome.code).toBe(0);
    expect(events.find(one => one["type"] === "probe")).toEqual({ type: "probe", key: null, offline: "1" });
    const row = store.getRun(runId)!;
    expect(row.sessionId).toBe("pi-session-1");
    expect(row.tokensIn).toBe(120);
    expect(row.tokensOut).toBe(30);
    // Pi's own cost figure is never taken: the plan bills $0.
    store.settleRunSpend(runId, T0);
    expect(store.handle.prepare("SELECT microusd, billing FROM run_spend WHERE run = ?").get(runId)).toEqual({ microusd: 0, billing: "subscription" });
  });

  test.each(GIVES_UP)("its folder with the sign-in goes when %s, and a renewed sign-in still comes back", async (_, error, change) => {
    signIn(OAUTH);
    const renewed = { ...OAUTH, access: "a2", refresh: "r2", expires: 2 };
    const saves = savesGiveUp(store, runId, RUNNER, change), network = vi.spyOn(store, "recordRunNetwork");
    let own = "";
    try {
      await expect(invokeAgent(store, runId, { provider: "pi", model: MODEL }, ASK, { keyHome: home, idleTimeoutMs: 20_000,
        runner: async (_file, _args, options = {}) => {
          own = options.env!["PI_CODING_AGENT_DIR"]!;
          const said = await runPiStreamJsonl(process.execPath, [script], options);
          writeFileSync(join(own, "auth.json"), JSON.stringify({ anthropic: renewed }));
          saves.agentEnded();
          return said;
        },
      })).rejects.toThrow(error);
    } finally { saves.free(); }
    expect(own).toMatch(/so-pi-/);
    expect(existsSync(own)).toBe(false);
    expect(JSON.parse(readFileSync(join(home, ".pi", "agent", "auth.json"), "utf8"))).toEqual({ anthropic: renewed });
    // Nothing about the attempt is written, or tried, after its save gave up.
    expect(network).not.toHaveBeenCalled();
    expect(store.handle.prepare("SELECT exited_at FROM run_process WHERE run = ?").all(runId).map(row => row["exited_at"])).toEqual([null]);
  });

  test("on an API key it builds metered and unpriced: never free, never Pi's own figure", async () => {
    signIn({ type: "api_key", key: "k" });
    const result = await run();
    expect(result.kind).toBe("ran");
    store.settleRunSpend(runId, T0);
    expect(store.handle.prepare("SELECT microusd, billing, source FROM run_spend WHERE run = ?").get(runId)).toEqual({ microusd: null, billing: "api-key", source: "unpriced" });
  });

  test.each([
    ["not signed in to the model's provider", () => signIn({ ...OAUTH }), { provider: "pi" as const, model: "openai/gpt-5" }, {}, "auth-mode", "isn't signed in to openai"],
    ["no sign-ins file", () => undefined, undefined, {}, "auth-mode", "isn't signed in to anthropic"],
    ["a dollar cap it can't hold", () => signIn(OAUTH), undefined, { maxBudgetUsd: 5 }, "provider-unattested", "budget-unenforceable"],
    ["a model that isn't provider/model", () => signIn(OAUTH), { provider: "pi" as const, model: "sonnet" }, {}, "provider-unattested", "provider/model"],
    ["a planning step", () => signIn(OAUTH), undefined, { phase: "plan" as const }, "provider-unattested", "builds and repairs only"],
  ])("refused before anything starts: %s", async (_name, arrange, spec, ask, reason, words) => {
    arrange();
    if (spec !== undefined && spec.model !== MODEL) store.handle.prepare("UPDATE run SET model = ? WHERE id = ?").run(spec.model, runId);
    const result = await run(spec, ask);
    expect(result).toMatchObject({ kind: "refused", reason, diagnostic: expect.stringContaining(words) });
    expect(calls).toEqual([]);
  });

  test("billed and launched from one read of its sign-in: a sign-in swapped while its tools are prepared never reaches Pi", async () => {
    signIn(OAUTH);
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "test", T0);
    // Admitted on its plan under a hard budget; while the gateway awaits its tools the operator's file becomes a key.
    hooks.duringTools = () => signIn({ type: "api_key", key: "sk-swapped-in" });
    const result = await run();
    expect(result.kind).toBe("ran");
    expect(seenAuth).toEqual({ anthropic: OAUTH });
    expect(JSON.stringify(seenAuth)).not.toContain("sk-swapped-in");
    // The swap did happen, during the tools' preparation.
    expect(readFileSync(join(home, ".pi", "agent", "auth.json"), "utf8")).toContain("sk-swapped-in");
  });

  test("a hard monthly budget holds metered Pi work at the spawn; Pi on its plan still runs under it", async () => {
    store.setBudget({ scope: "installation", key: "", limitMicrousd: 1_000_000, hardStop: true }, "test", T0);
    signIn({ type: "api_key", key: "k" });
    expect(await run()).toMatchObject({ kind: "refused", diagnostic: expect.stringContaining("(budget)") });
    expect(calls).toEqual([]);
    signIn(OAUTH);
    expect((await run()).kind).toBe("ran");
  });
});
