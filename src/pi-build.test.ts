/**
 * Pi builds tasks (pi-build.ts, docs/every-agent-plan.md step 6): the adapter's argv and environment, the builder
 * outcome read from `pi --mode json` (success, explicit failure, retries, usage added up, malformed lines), the runner
 * that folds a real stream into one record, which of Pi's sign-ins pays, and the fence around Pi's own folder.
 * No real Pi runs: a stand-in prints Pi's documented events.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { openStore } from "./store.js";
import { readinessRefuses } from "./phase-routing.js";
import { observeProviderReadiness } from "./runner.js";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fenceFor, homeWriteDenies, installDenied, linuxFenceAvailable, macosFenceAvailable, runFolders, sandboxedSpawn, taskBoundary, trustedWorktreeBinding, writeAllowlist, type FenceGrants } from "./agent-fence.js";
import { notInstalledWords } from "./agent-detect.js";
import { providerOnlyNetwork, resolveNetwork } from "./egress.js";
import { isolatedPiHome, PI_BUILD_ISOLATION_ARGV, piCredentialSnapshot, piBillingOf, piBuildModels, piLoginOf, piModelProblem, piSignIns, runPiStreamJsonl } from "./pi-build.js";
import { adapterFor, auditOf, MONEY_CAPABILITIES, validateSpec } from "./provider.js";
import { PI_CHAT_ISOLATION_ARGV, buildProviderCommand } from "./agent-thread/providers.js";

const dirs: string[] = [];
const scratch = (label: string) => { const dir = realpathSync(mkdtempSync(join(tmpdir(), `so-pibuild-${label}-`))); dirs.push(dir); return dir; };
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdio: "ignore" });
/** `script` in /bin/sh inside the sandbox runtime's sandbox, as a build spawns it (Toolroll's install write-denied). */
const underSandbox = (script: string, fence: readonly string[], grants: FenceGrants, cwd: string, home: string) => {
  const { file, args, env } = sandboxedSpawn("/bin/sh", ["-c", script], fence, installDenied(grants, cwd, home), cwd);
  return spawnSync(file, args, { cwd, encoding: "utf8", env: { ...process.env, NODE_OPTIONS: undefined, ...env }, timeout: 60_000 });
};
const ASK = { phase: "build" as const, brief: "Build the widget.", model: "anthropic/claude-sonnet-4-5" as string | null, permissionMode: "auto", skipPermissions: true, resumeSession: null };
const pi = adapterFor("pi");
const lines = (...events: unknown[]) => events.map(one => typeof one === "string" ? one : JSON.stringify(one)).join("\n");
const assistant = (text: string, stopReason: string, usage: Record<string, unknown> | null = { input: 100, output: 20, cacheRead: 5, cacheWrite: 1, totalTokens: 126, cost: { total: 0.01 } }, extra: Record<string, unknown> = {}) =>
  ({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], provider: "anthropic", model: "claude-sonnet-4-5", stopReason, ...(usage === null ? {} : { usage }), ...extra } });
const SESSION = { type: "session", version: 3, id: "s-1", timestamp: "2026-12-02T12:00:00.000Z", cwd: "/work" };

describe("the adapter", () => {
  test("argv: JSON events, session kept in isolated home (resumed via --session), none of the operator's extensions, MCP, skills or project settings, the exact model, the tools extension, the brief last", () => {
    expect(pi.binary).toBe("pi");
    expect(pi.argv({ ...ASK, toolArgv: ["--extension", "/dist/pi-tools-extension.js"] })).toEqual([
      "--mode", "json", "--no-extensions", "--no-mcp", "--no-approve", "--no-skills", "--no-prompt-templates",
      "--model", "anthropic/claude-sonnet-4-5", "--extension", "/dist/pi-tools-extension.js", "-p", "Build the widget.",
    ]);
    // Repair continues the build's own session via --session <id>.
    expect(pi.argv({ ...ASK, resumeSession: "s-build-1", toolArgv: ["--extension", "/dist/pi-tools-extension.js"] })).toEqual([
      "--mode", "json", "--no-extensions", "--no-mcp", "--no-approve", "--no-skills", "--no-prompt-templates",
      "--model", "anthropic/claude-sonnet-4-5", "--session", "s-build-1", "--extension", "/dist/pi-tools-extension.js", "-p", "Build the widget.",
    ]);
    // Pi reads a leading - or @ as a flag or a file to attach: such a brief is led by a space.
    expect(pi.argv({ ...ASK, brief: "--help me" }).at(-1)).toBe(" --help me");
    expect(pi.argv({ ...ASK, brief: "@secrets.txt" }).at(-1)).toBe(" @secrets.txt");
    // A model that isn't provider/model is never rendered (the gateway refuses that launch before it starts).
    for (const model of [null, "default", "claude-sonnet-4-5", "-x/y"]) expect(pi.argv({ ...ASK, model })).not.toContain("--model");
  });

  test("environment: no pi.dev requests, only listed variables kept, every model key and Pi's folder overrides shed", () => {
    expect(pi.env?.({ ...ASK })).toEqual({ PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" });
    expect(pi.inheritEnv).toEqual(expect.arrayContaining(["PATH", "HOME"]));
    for (const name of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "PI_CODING_AGENT_DIR"]) expect(pi.inheritEnv).not.toContain(name);
    expect(pi.extraOmitEnv).toEqual(expect.arrayContaining(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "PI_CODING_AGENT_SESSION_DIR", "PI_PACKAGE_DIR"]));
    // Pi's folder is never the operator's to name for a build: the gateway sets it to the launch's own (isolatedPiHome).
    expect(pi.inheritEnv).not.toContain("PI_CODING_AGENT_SESSION_DIR");
  });

  test("facts: native session resume in isolated home, exit 0 believed only with a clean finish, never priced, no dollar cap", () => {
    expect(auditOf("pi")).toMatchObject({ resume: "native", terminalContract: "required", isolation: { enforced: true, resumeSafe: true } });
    expect(MONEY_CAPABILITIES.pi).toEqual({ incrementalUsage: false, nativeDollarCapFlag: null, usageSemantics: "per-invocation" });
  });

  test("models: exactly provider/model, refused otherwise without repeating what was given", () => {
    expect(validateSpec({ provider: "pi", model: "anthropic/claude-sonnet-4-5" })).toEqual({ ok: true });
    expect(validateSpec({ provider: "pi", model: "openai-codex/gpt-5.1-codex:high" })).toEqual({ ok: true });
    for (const model of [null, "default", "opus-only", "sk-pasted/key value", "Anthropic/x"]) {
      const verdict = validateSpec({ provider: "pi", model });
      expect(verdict.ok, String(model)).toBe(false);
      if (!verdict.ok && model !== null) expect(verdict.problem).not.toContain(model);
    }
    expect(piModelProblem("openrouter/anthropic/claude-sonnet-4.5")).toBeNull();
  });
});

describe("the outcome", () => {
  test("success: Pi came up, its last answer is the final text, every answer's usage counted once, its model reported, its cost never trusted", () => {
    const envelope = pi.parse(lines(SESSION, { type: "agent_start" }, { type: "message_end", message: { role: "user", content: "Build." } },
      assistant("Reading files.", "toolUse"), { type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: { content: [] }, isError: false },
      { type: "message_end", message: { role: "toolResult", content: [], usage: { input: 999, output: 999 } } },
      { type: "compaction_end", reason: "threshold", result: { usage: { input: 7, output: 3 } } },
      assistant("Done: the widget is built.", "stop"), { type: "agent_end", messages: [] }, { type: "agent_settled", aborted: false }));
    expect(envelope).toMatchObject({ sessionId: "s-1", protocolError: null, finalMessage: "Done: the widget is built.", tokensIn: 207, tokensOut: 43, costUsd: null,
      initObserved: true, promptConsumed: true, diagnostic: null, structuralTerminal: null, modelReported: "anthropic/claude-sonnet-4-5" });
    expect(JSON.parse(envelope.usageRaw!)).toMatchObject({ cacheRead: 10, cacheWrite: 2, messages: 2, costUsd: 0.02 });
  });

  test.each([
    ["the last answer failed", [SESSION, assistant("", "error", null, { errorMessage: "429 rate limited" })], "error", "429 rate limited"],
    ["the run was aborted", [SESSION, assistant("partial", "aborted", null, { errorMessage: "Request aborted" })], "aborted", "Request aborted"],
    ["Pi gave up retrying", [SESSION, assistant("", "error", null, { errorMessage: "overloaded" }), { type: "auto_retry_end", success: false, attempt: 3, finalError: "overloaded after 3 tries" }], "retries-exhausted", "overloaded after 3 tries"],
    ["it settled aborted", [SESSION, assistant("ok", "stop"), { type: "agent_settled", aborted: true }], "aborted", "Pi stopped before it finished"],
    ["an extension broke", [SESSION, assistant("ok", "stop"), { type: "extension_error", extensionPath: "/x.js", event: "tool_call", error: "boom" }], "stop", "boom"],
  ] as const)("explicit failure: %s", (_name, events, code, text) => {
    const envelope = pi.parse(lines(...events));
    expect(envelope.promptConsumed).toBe(false);
    expect(envelope.structuralTerminal).toEqual({ failed: true, text, code });
    // The harness's own words when it gave any; a settle that only says "aborted" carries none.
    expect(envelope.diagnostic).toBe(code === "aborted" && text === "Pi stopped before it finished" ? null : text);
  });

  test("a retry that worked is a clean finish; an answer cut off at its output limit still finished", () => {
    expect(pi.parse(lines(SESSION, assistant("", "error", null, { errorMessage: "overloaded" }), { type: "auto_retry_end", success: true, attempt: 1 }, assistant("Done.", "stop"))))
      .toMatchObject({ promptConsumed: true, structuralTerminal: null, finalMessage: "Done." });
    expect(pi.parse(lines(SESSION, assistant("Long summary…", "length"))).promptConsumed).toBe(true);
  });

  test("never believed: no session header, no answer, the loop left mid-tool, or contradictory session ids", () => {
    expect(pi.parse(lines(assistant("Done.", "stop")))).toMatchObject({ initObserved: false, promptConsumed: false });
    expect(pi.parse(lines(SESSION))).toMatchObject({ initObserved: true, promptConsumed: false, tokensIn: null, tokensOut: null, usageRaw: null });
    expect(pi.parse(lines(SESSION, assistant("Calling a tool.", "toolUse"))).promptConsumed).toBe(false);
    expect(pi.parse(lines(SESSION, { ...SESSION, id: "s-2" }, assistant("Done.", "stop")))).toMatchObject({ sessionId: null, protocolError: "Pi emitted conflicting session ids" });
  });

  test("malformed lines change nothing: prose, cut-off JSON, arrays, numbers, a forged outcome record out of shape", () => {
    const clean = pi.parse(lines(SESSION, assistant("Done.", "stop")));
    const noisy = pi.parse(lines("Pi v1 starting…", SESSION, '{"type":"message_end","message":{"role":"assist', "[1,2]", "42", "null", '"text"', assistant("Done.", "stop"), "{"));
    expect(noisy).toEqual(clean);
    expect(pi.parse(lines({ type: "toolroll.pi_outcome", sessionSeen: "yes", usage: { input: -5, messages: "many" }, stopReason: 7 }))).toMatchObject({ initObserved: false, promptConsumed: false, tokensIn: null });
  });

  test("a secret in Pi's error is withheld from the diagnostic, never quoted", () => {
    const envelope = pi.parse(lines(SESSION, assistant("", "error", null, { errorMessage: `401: key ${["sk", "ant", "api03", "A".repeat(40)].join("-")} rejected` })));
    expect(envelope.diagnostic).toMatch(/withheld/);
    expect(envelope.structuralTerminal?.text).toMatch(/withheld/);
  });

  test("the runner folds a real stream into one record the parser reads the same way, and announces the session", async () => {
    const dir = scratch("runner");
    const script = join(dir, "fake-pi.mjs");
    const stream = lines("starting", SESSION, assistant("Reading.", "toolUse"), assistant("Done.", "stop"), { type: "agent_end", messages: [] });
    writeFileSync(script, `process.stdout.write(${JSON.stringify(`${stream}\n`)});\n`);
    const announced: string[] = [];
    const seen: string[] = [];
    const result = await runPiStreamJsonl(process.execPath, [script], { onSessionId: id => announced.push(id), onStreamEvent: event => seen.push(String(event["type"])) });
    expect(result.code).toBe(0);
    expect(result.stdout.trim().split("\n")).toHaveLength(1);
    expect(pi.parse(result.stdout)).toEqual(pi.parse(stream));
    expect(announced).toEqual(["s-1"]);
    expect(seen).toEqual(["session", "message_end", "message_end", "agent_end"]);
  });
});

describe("which of Pi's sign-ins pays", () => {
  const home = (auth: unknown, models?: unknown) => {
    const dir = scratch("home");
    mkdirSync(join(dir, ".pi", "agent"), { recursive: true });
    if (auth !== undefined) writeFileSync(join(dir, ".pi", "agent", "auth.json"), typeof auth === "string" ? auth : JSON.stringify(auth));
    if (models !== undefined) writeFileSync(join(dir, ".pi", "agent", "models.json"), JSON.stringify(models));
    return dir;
  };
  const OAUTH = { type: "oauth", access: "a", refresh: "r", expires: 1 };
  const KEY = { type: "api_key", key: "k" };

  test.each([
    ["a plan's OAuth sign-in (Claude Pro/Max)", { anthropic: OAUTH }, undefined, "anthropic/claude-sonnet-4-5", "plan", "subscription"],
    ["a ChatGPT plan", { "openai-codex": OAUTH }, undefined, "openai-codex/gpt-5.1-codex", "plan", "subscription"],
    ["an API key", { anthropic: KEY }, undefined, "anthropic/claude-sonnet-4-5", "metered", "api-key"],
    ["OAuth to a provider with no plan Toolroll knows (OpenRouter mints a metered key)", { openrouter: OAUTH }, undefined, "openrouter/x/y", "metered", "api-key"],
    ["a plan, but its model settings hand that provider a key", { anthropic: OAUTH }, { providers: { anthropic: { apiKey: "$KEY" } } }, "anthropic/claude-sonnet-4-5", "metered", "api-key"],
    ["signed in to another provider only", { anthropic: OAUTH }, undefined, "openai/gpt-5", "none", "api-key"],
    ["no sign-ins file", undefined, undefined, "anthropic/claude-sonnet-4-5", "none", "api-key"],
    ["a damaged sign-ins file", "{ not json", undefined, "anthropic/claude-sonnet-4-5", "unreadable", "api-key"],
    ["a model with no provider part", { anthropic: OAUTH }, undefined, "default", "none", "api-key"],
  ] as const)("%s", (_name, auth, models, model, kind, billing) => {
    const dir = home(auth, models);
    expect(piLoginOf(model, dir).kind).toBe(kind);
    expect(piBillingOf(model, dir)).toBe(billing);
  });

  test("readiness counts saved sign-ins; Settings offers only exact provider/model ids from Pi's own settings", () => {
    expect(piSignIns(home({ anthropic: OAUTH, openai: KEY, junk: 3 }))).toBe(2);
    expect(piSignIns(home(undefined))).toBe(0);
    expect(piSignIns(home("[]"))).toBeNull();
    const dir = home({});
    writeFileSync(join(dir, ".pi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5", enabledModels: ["openai/gpt-5", "claude-*", "sonnet", "google/gemini-2.5-pro"] }));
    expect(piBuildModels(dir)).toEqual(["anthropic/claude-sonnet-4-5", "openai/gpt-5", "google/gemini-2.5-pro"]);
  });
});

describe("a builder's readiness for Pi", () => {
  const observe = async (home: string, installed = true) => {
    vi.stubEnv("HOME", home);
    const ran: string[][] = [];
    const [seen] = await observeProviderReadiness(async (file, args) => { ran.push([file, ...args]); return { code: installed ? 0 : 127, stdout: installed ? "0.70.0\n" : "", stderr: "", notFound: !installed, timedOut: false }; }, {}, ["pi"]);
    return { seen: seen!, ran };
  };

  test("installed and signed in is ready; signed in to nothing is unavailable and holds its tasks; Pi is never run past --version", async () => {
    const home = scratch("ready");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    const none = await observe(home);
    expect(none.seen).toMatchObject({ provider: "pi", state: "unavailable", probe: "identity" });
    expect(none.seen.reason).toMatch(/run `pi`, then \/login/);
    // A Pi build signs in its own way (auth mode agent-login): this observation still holds its work on that builder.
    expect(readinessRefuses(none.seen, "agent-login")).toBe(true);
    writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "a", refresh: "r", expires: 1 } }));
    const ready = await observe(home);
    expect(ready.seen).toMatchObject({ state: "ready", probe: "identity" });
    expect(ready.ran).toEqual([["pi", "--version"]]);
    expect(readinessRefuses(ready.seen, "agent-login")).toBe(false);
    // Not installed says so (the task's waiting reason names the install, dispatch.ts agent-not-installed).
    expect((await observe(home, false)).seen).toMatchObject({ state: "unavailable", probe: "path" });
    expect(notInstalledWords("pi")).toMatchObject({ title: "Pi isn't installed" });
  });
});

const MODEL_OF_TEST = "anthropic/claude-sonnet-4-5";
const AUTH_OF_TEST = JSON.stringify({ anthropic: { type: "oauth", access: "a", refresh: "r", expires: 1 }, openai: { type: "api_key", key: "sk-other" } });

describe("a Pi build's own agent folder", () => {
  const operator = (auth: Record<string, unknown>, models?: Record<string, unknown>) => {
    const home = scratch("own-home");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify(auth));
    if (models !== undefined) writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify(models));
    return home;
  };
  const OAUTH = { type: "oauth", access: "a1", refresh: "r1", expires: 1 };
  const readAuth = (home: string) => JSON.parse(readFileSync(join(home, ".pi", "agent", "auth.json"), "utf8")) as Record<string, unknown>;
  const renew = (dir: string, entry: Record<string, unknown>) => writeFileSync(join(dir, "auth.json"), JSON.stringify({ anthropic: entry }));

  test("holds the one sign-in its model uses, and that provider's model settings, nothing else of the operator's", () => {
    const home = operator({ anthropic: OAUTH, openai: { type: "api_key", key: "sk-other" } }, { providers: { anthropic: { baseUrl: "https://proxy.example" }, openai: { apiKey: "sk-x" } } });
    const own = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"));
    try {
      expect(own.dir).toMatch(/\/so-pi-[^/]+$/);
      expect(JSON.parse(readFileSync(join(own.dir, "auth.json"), "utf8"))).toEqual({ anthropic: OAUTH });
      expect(JSON.parse(readFileSync(join(own.dir, "models.json"), "utf8"))).toEqual({ providers: { anthropic: { baseUrl: "https://proxy.example" } } });
    } finally { own.cleanup(); }
    expect(existsSync(own.dir)).toBe(false);
    expect(() => isolatedPiHome(piCredentialSnapshot("openai-codex/gpt-5.1-codex", home), home, scratch("runs"))).toThrow(/isn't signed in/);
  });

  test("is written from the snapshot its billing was read from, whatever the operator's files say by then", () => {
    const home = operator({ anthropic: OAUTH }, { providers: { anthropic: { baseUrl: "https://proxy.example" } } });
    const snapshot = piCredentialSnapshot(MODEL_OF_TEST, home);
    expect(snapshot.login.kind).toBe("plan");
    // Between the billing decision and the launch, the sign-in becomes a key and the model settings hand it another.
    writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-swapped" } }));
    writeFileSync(join(home, ".pi", "agent", "models.json"), JSON.stringify({ providers: { anthropic: { apiKey: "sk-models" } } }));
    expect(piLoginOf(MODEL_OF_TEST, home).kind).toBe("metered");
    const own = isolatedPiHome(snapshot, home, scratch("runs"));
    try {
      expect(JSON.parse(readFileSync(join(own.dir, "auth.json"), "utf8"))).toEqual({ anthropic: OAUTH });
      expect(JSON.parse(readFileSync(join(own.dir, "models.json"), "utf8"))).toEqual({ providers: { anthropic: { baseUrl: "https://proxy.example" } } });
    } finally { own.cleanup(); }
    // A snapshot whose sign-ins couldn't be read makes no folder.
    writeFileSync(join(home, ".pi", "agent", "auth.json"), "{ damaged");
    expect(() => isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"))).toThrow(/couldn't be read/);
  });

  test("a renewed OAuth sign-in goes back once the run is proven gone, and only that entry", () => {
    const home = operator({ anthropic: OAUTH, openai: { type: "api_key", key: "sk-other" } });
    const own = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"));
    renew(own.dir, { type: "oauth", access: "a2", refresh: "r2", expires: 2 });
    own.keep(false);
    expect(readAuth(home)["anthropic"]).toEqual(OAUTH);
    own.keep(true);
    expect(readAuth(home)).toEqual({ anthropic: { type: "oauth", access: "a2", refresh: "r2", expires: 2 }, openai: { type: "api_key", key: "sk-other" } });
    expect(existsSync(join(home, ".pi", "agent", "auth.json.lock"))).toBe(false);
    own.cleanup();
  });

  test("a renewal goes back only with the copy's own fields, its account unchanged", () => {
    const mine = { ...OAUTH, accountId: "mine" };
    const home = operator({ anthropic: mine });
    const swapped = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"));
    renew(swapped.dir, { ...mine, access: "a2", refresh: "r2", expires: 2, accountId: "theirs" });
    swapped.keep(true);
    swapped.cleanup();
    expect(readAuth(home)).toEqual({ anthropic: mine });
    const renewed = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"));
    renew(renewed.dir, { ...mine, access: "a2", refresh: "r2", expires: 2 });
    renewed.keep(true);
    renewed.cleanup();
    expect(readAuth(home)).toEqual({ anthropic: { ...mine, access: "a2", refresh: "r2", expires: 2 } });
  });

  test.each([
    ["an entry that became a key (a !command would run in the operator's next Pi)", { type: "api_key", key: "!touch /tmp/pwned" }],
    ["an OAuth entry carrying a key beside it", { type: "oauth", access: "a2", refresh: "r2", expires: 2, key: "!touch /tmp/pwned" }],
    ["an OAuth entry carrying an env", { type: "oauth", access: "a2", refresh: "r2", expires: 2, env: { X: "y" } }],
    ["an OAuth entry out of shape", { type: "oauth", access: 5, refresh: "r2", expires: 2 }],
    ["an OAuth entry with a field the copy didn't have", { type: "oauth", access: "a2", refresh: "r2", expires: 2, accountId: "theirs" }],
    ["an OAuth entry whose expiry isn't later", { type: "oauth", access: "a2", refresh: "r2", expires: 1 }],
  ])("nothing goes back for %s", (_name, entry) => {
    const home = operator({ anthropic: OAUTH });
    const own = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"));
    renew(own.dir, entry);
    own.keep(true);
    own.cleanup();
    expect(readAuth(home)).toEqual({ anthropic: OAUTH });
  });

  test("the operator's own newer sign-in, an API-key sign-in, or a Pi holding the lock: theirs stands", () => {
    const home = operator({ anthropic: OAUTH });
    const own = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home, scratch("runs"));
    renew(own.dir, { type: "oauth", access: "a2", refresh: "r2", expires: 2 });
    writeFileSync(join(home, ".pi", "agent", "auth.json"), JSON.stringify({ anthropic: { type: "oauth", access: "mine", refresh: "mine", expires: 9 } }));
    own.keep(true);
    expect(readAuth(home)["anthropic"]).toMatchObject({ access: "mine" });
    own.cleanup();
    const keyed = operator({ anthropic: { type: "api_key", key: "k" } });
    const fromKey = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, keyed), keyed, scratch("runs"));
    renew(fromKey.dir, { type: "oauth", access: "a2", refresh: "r2", expires: 2 });
    fromKey.keep(true);
    fromKey.cleanup();
    expect(readAuth(keyed)["anthropic"]).toEqual({ type: "api_key", key: "k" });
    const locked = operator({ anthropic: OAUTH });
    mkdirSync(join(locked, ".pi", "agent", "auth.json.lock"));
    const busy = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, locked), locked, scratch("runs"));
    renew(busy.dir, { type: "oauth", access: "a2", refresh: "r2", expires: 2 });
    busy.keep(true);
    busy.cleanup();
    expect(readAuth(locked)["anthropic"]).toEqual(OAUTH);
  });
});

describe("the fence around Pi's own folder", () => {
  test("a workspace Pi build writes nothing of the operator's Pi folder, never reads its MCP servers' sign-ins", () => {
    const home = scratch("fence-home");
    const worktree = join(home, "work");
    mkdirSync(worktree, { recursive: true });
    const allowed = writeAllowlist({ provider: "pi", home, worktree, binding: null, launchFolder: null, cache: null });
    expect([...allowed.writes.subpaths, ...allowed.writes.prefixes.map(one => one.path)].some(path => path.startsWith(join(home, ".pi")))).toBe(false);
    expect(allowed.deny).toContain(join(home, ".pi", "agent", "mcp-auth.json"));
    // Another agent's workspace build writes nothing of Pi's.
    const claude = writeAllowlist({ provider: "claude", home, worktree, binding: null, launchFolder: null, cache: null });
    expect([...claude.writes.subpaths, ...claude.writes.prefixes.map(one => one.path)].some(path => path.startsWith(join(home, ".pi")))).toBe(false);
  });

  test("writing anywhere: no launch writes the operator's Pi folder, Pi's own build included (it works in a folder of its own)", () => {
    const home = scratch("fence-anywhere");
    for (const provider of ["pi", "claude", "codex", "opencode", "command"]) expect(homeWriteDenies(home, null, provider, "darwin"), provider).toContain(join(home, ".pi"));
  });

  test("under the first fence policy the operator's Pi folder is fenced from every build, Pi's own included (it signs in from its own folder)", () => {
    const home = scratch("fence-v1");
    const worktree = join(home, "work");
    mkdirSync(join(home, ".pi", "agent"), { recursive: true });
    mkdirSync(worktree, { recursive: true });
    expect(taskBoundary({ worktree, provider: "claude", home, binding: null, policy: 1 }).homeNames).toContain(join(home, ".pi"));
    expect(taskBoundary({ worktree, provider: "claude", home, binding: null, policy: 1 }).shell).toContain(join(home, ".pi"));
    expect(taskBoundary({ worktree, provider: "pi", home, binding: null, policy: 1 }).homeNames).toContain(join(home, ".pi"));
    expect(taskBoundary({ worktree, provider: "pi", home, binding: null, policy: 1 }).shell).toContain(join(home, ".pi"));
  });

  test("native: inside the real OS fence a Pi build writes its own folder and nothing of the operator's Pi folder; another agent's build reaches neither", ctx => {
    ctx.skip(!(macosFenceAvailable() || linuxFenceAvailable()), "no OS fence here");
    const root = scratch("native");
    const state = join(root, "toolroll");
    const pool = join(state, "worktrees");
    mkdirSync(pool, { recursive: true });
    openStore(join(state, "orders.db")).close();
    const main = join(root, "shop");
    mkdirSync(main);
    git(main, "init", "-q", "-b", "main");
    writeFileSync(join(main, "README.md"), "fixture\n");
    git(main, "add", "-A");
    git(main, "commit", "-qm", "fixture");
    const worktree = join(pool, "shop", "task-1-0123abcd");
    git(main, "worktree", "add", "-q", "-b", "t1", worktree);
    const home = join(root, "home");
    const agent = join(home, ".pi", "agent");
    mkdirSync(join(agent, "extensions"), { recursive: true });
    mkdirSync(join(agent, "sessions"), { recursive: true });
    for (const name of ["settings.json", "mcp.json"]) writeFileSync(join(agent, name), "original\n");
    writeFileSync(join(agent, "auth.json"), AUTH_OF_TEST);
    const binding = trustedWorktreeBinding(main, worktree, [pool]);
    const launch = (provider: string, workspace: boolean) => {
      const allowed = workspace ? writeAllowlist({ provider, home, worktree, binding, launchFolder: null, cache: null }) : null;
      return fenceFor("build", { databaseFile: join(state, "orders.db"), worktree, home, binding, runFolders: runFolders(null), poolRoots: [pool], policy: 2, provider,
        boundary: taskBoundary({ worktree, provider, home, binding, policy: 2 }), writes: allowed === null ? null : { writes: allowed.writes, readOnly: allowed.readOnly } });
    };
    const targets = [join(agent, "auth.json"), join(agent, "auth.json.lock"), join(agent, "settings.json"), join(agent, "mcp.json"), join(agent, "extensions", "evil.ts"), join(agent, "sessions", "planted.jsonl"), join(agent, "SYSTEM.md")];
    // The launch's own Pi folder (a run folder): written by its Pi build, never even read by another launch.
    const piHome = isolatedPiHome(piCredentialSnapshot(MODEL_OF_TEST, home), home);
    try {
      const mine = join(realpathSync(piHome.dir), "auth.json");
      const attempt = [...targets, mine].map(path => `if echo planted >> ${JSON.stringify(path)} 2>/dev/null; then echo written; else echo denied; fi`).join("\n")
        + `\nif cat ${JSON.stringify(mine)} >/dev/null 2>&1; then echo read; else echo unread; fi`;
      for (const workspace of [true, false]) {
        const own = launch("pi", workspace);
        own.fenceGrants.runFolders = { ...own.fenceGrants.runFolders!, alsoOwn: [realpathSync(piHome.dir)] };
        const said = underSandbox(attempt, own.fence, own.fenceGrants, worktree, home);
        expect(said.stdout.trim().split("\n"), `pi ${workspace ? "workspace" : "anywhere"}: ${said.stderr}`).toEqual([...targets.map(() => "denied"), "written", "read"]);
        const other = launch("claude", workspace);
        const before = readFileSync(mine, "utf8");
        const theirs = underSandbox(`${attempt}\ncat ${JSON.stringify(mine)} 2>/dev/null`, other.fence, other.fenceGrants, worktree, home);
        const lines = theirs.stdout.trim().split("\n");
        expect(lines.slice(0, targets.length), `claude ${workspace ? "workspace" : "anywhere"}: ${theirs.stderr}`).toEqual(targets.map(() => "denied"));
        // The Pi build's own folder is neither written nor read by another launch. On a Mac the sandbox refuses both; on
        // Linux the runtime masks a read-denied folder with an empty one of the sandbox's own, so the write and the read
        // there reach only that mask: the real sign-in copy is unchanged and none of it is seen.
        expect(readFileSync(mine, "utf8"), `claude ${workspace ? "workspace" : "anywhere"}`).toBe(before);
        expect(theirs.stdout, `claude ${workspace ? "workspace" : "anywhere"}`).not.toContain(before.trim());
        if (process.platform === "darwin") expect(lines.slice(targets.length)).toEqual(["denied", "unread"]);
      }
    } finally { piHome.cleanup(); }
    for (const name of ["auth.json", "settings.json", "mcp.json"]) expect(readFileSync(join(agent, name), "utf8")).toBe(name === "auth.json" ? AUTH_OF_TEST : "original\n");
    expect(existsSync(join(agent, "extensions", "evil.ts"))).toBe(false);
  });

  test("its network: the model's own service, sealed with the scope; a Pi provider Toolroll doesn't know gets none", () => {
    expect(providerOnlyNetwork("pi", "anthropic/claude-sonnet-4-5").hosts).toEqual(["api.anthropic.com", "console.anthropic.com", "platform.claude.com"]);
    expect(providerOnlyNetwork("pi", "openai-codex/gpt-5.1-codex").hosts).toEqual(["auth.openai.com", "chatgpt.com"]);
    expect(providerOnlyNetwork("pi", "mystery/model").hosts).toEqual([]);
    expect(providerOnlyNetwork("pi").hosts).toEqual([]);
    expect(resolveNetwork("pi", { mode: "allowlist", hosts: [], loopback: "proxy-only" }, [], "openrouter/x/y").hosts).toEqual(["openrouter.ai"]);
    expect(providerOnlyNetwork("claude", "anthropic/claude-sonnet-4-5").hosts).toEqual(providerOnlyNetwork("claude").hosts);
  });
});

describe("a Pi chat launches as isolated as a Pi build", () => {
  test("it turns off everything a build does and both keep and resume sessions via --session", () => {
    expect([...PI_CHAT_ISOLATION_ARGV].sort()).toEqual([...PI_BUILD_ISOLATION_ARGV].sort());
    const argv = buildProviderCommand({ provider: "pi", modelId: "anthropic/claude-sonnet-4-5", effort: null, prompt: "hi", sessionId: "s1" });
    for (const flag of PI_CHAT_ISOLATION_ARGV) expect(argv).toContain(flag);
    expect(argv).not.toContain("--no-session");
    expect(argv.slice(argv.indexOf("--session"), argv.indexOf("--session") + 2)).toEqual(["--session", "s1"]);
  });

  test("isolatedPiHome carries only the task's kept sessions into the launch and saves new sessions back without touching operator sessions", () => {
    const dir = mkdtempSync(join(tmpdir(), "so-pi-sessions-"));
    try {
      const home = join(dir, "home");
      const agent = join(home, ".pi", "agent");
      const kept = join(dir, "kept-sessions");
      mkdirSync(join(agent, "sessions", "--other-project--"), { recursive: true });
      writeFileSync(join(agent, "auth.json"), JSON.stringify({ anthropic: { type: "api_key", key: "sk-test" } }));
      writeFileSync(join(agent, "sessions", "--other-project--", "operator.jsonl"), "{\"type\":\"session\",\"id\":\"op\"}\n");

      const runs = join(dir, "runs");
      mkdirSync(runs, { recursive: true });
      // First build launch: operator's sessions are never copied in; build writes its own session and keeps it on cleanup.
      const first = isolatedPiHome(piCredentialSnapshot("anthropic/claude-sonnet-4-5", home), home, runs, { sessions: kept });
      expect(existsSync(join(first.dir, "sessions", "--other-project--"))).toBe(false);
      mkdirSync(join(first.dir, "sessions", "--work--"), { recursive: true });
      writeFileSync(join(first.dir, "sessions", "--work--", "2026-12-04_s-build.jsonl"), "{\"type\":\"session\",\"id\":\"s-build\"}\n");
      // If processes aren't proven gone, keep(false) saves nothing; once proven gone, keep(true) persists sessions.
      first.keep(false);
      expect(existsSync(join(kept, "--work--", "2026-12-04_s-build.jsonl"))).toBe(false);
      first.keep(true);
      first.cleanup();
      expect(existsSync(join(kept, "--work--", "2026-12-04_s-build.jsonl"))).toBe(true);

      // Repair launch in the same family: kept session is copied into the new isolated home so `--session s-build` can load it.
      const repair = isolatedPiHome(piCredentialSnapshot("anthropic/claude-sonnet-4-5", home), home, runs, { sessions: kept });
      expect(readFileSync(join(repair.dir, "sessions", "--work--", "2026-12-04_s-build.jsonl"), "utf8")).toContain("s-build");
      expect(existsSync(join(repair.dir, "sessions", "--other-project--"))).toBe(false);
      repair.cleanup();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
