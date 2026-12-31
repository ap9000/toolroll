import { answerTo } from "./asked-first.js";
/**
 * Sign-in pauses: an agent whose sign-in (or API key) stopped working is
 * classified `auth-expired`, takes no strike and no retry, requeues its task,
 * pauses dispatch for that provider only, tells a person exactly once per
 * incident on every connected channel, and lifts on the next working run,
 * sign-in check, or a person's resume — with one short "signed in again".
 * Scripted transports only; no live provider, Telegram or Slack is claimed.
 */
import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentSaidOf, openStore, planProblemsOf, type Store } from "./store.js";
import { classifyTerminal, isAuthFailure } from "./exhaustion.js";
import { acquire, finalize } from "./claim.js";
import { observeProviderReadiness, register } from "./runner.js";
import { invokeAgent, claudeAccessToken } from "./invoke.js";
import { planBackoffFor, planStoppedFor } from "./engine-reads.js";
import { directChatFence } from "./agent-thread/fence.js";
import { fenceFor, linuxFenceAvailable, macosFenceAvailable, runFolders } from "./agent-fence.js";
import { boundCheckout } from "../test/bound-checkout.js";
import { Writable } from "node:stream";
import { JSONL_EVENT_HARD_CAP, run, resolveChildEnv, runClaudeStreamJsonl, withSandboxEnv, type RunOptions } from "./exec.js";
import { isCredentialEnvName } from "./run-host.js";
import { flexibleAgentLaunch } from "./agent-thread/providers.js";
import { claudeDraftRunner } from "./flow-draft.js";
import { claudeTurnRunner } from "./subagents.js";
import { claudeSizer } from "./task-sizing.js";
import { searchWeb } from "./web-research.js";
import { performSubscriptionLeadRequest } from "./subscription-chat.js";
import { addApprover } from "./scope.js";
import { AUTH_TRIAL_MS, authPauseOf, authWaitOf, claimAuthTrial, giveBackAuthTrial, liftAuthPause, noteSignInProbe, openAuthPauses, pauseForAuth, signInGate, signInNotices } from "./provider-auth.js";
import { agentlessCommand, diagnoseTaskDispatch } from "./dispatch.js";
import { workIndexPage } from "./work-index.js";
import { installationStatus, renderInstallationStatus } from "./lead-status.js";
import { workspaceRevisionOf } from "./workspace-revision.js";

const T0 = new Date("2026-09-29T21:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const REPO = "/test/auth-project";
const RUNNER = "builder-1";
const TTL = 10 * 365 * 24 * 3600 * 1000;
const OK = { code: 0, stdout: "", stderr: "", timedOut: false, notFound: false };
const ASK = { phase: "build" as const, brief: "hi", maxTurns: 10, permissionMode: "acceptEdits", skipPermissions: false, resumeSession: null };
const legacy = (provider: string, phase: "build" | "plan" = "build") => ({ route: { routeDigest: "legacy", phase, provider, model: null, chosen: "legacy" as const } });
const CLAUDE_EXPIRED = "Failed to authenticate: OAuth session expired and could not be refreshed";
const claude = (text: string | null, failed = true) => classifyTerminal({ terminal: { failed, text, code: failed ? "error_during_execution" : "success" } });

describe("c1: the auth-expired class", () => {
  test("Claude, Codex, Gemini and API-key sign-in failures classify as auth-expired for any provider or version", () => {
    expect(claude(CLAUDE_EXPIRED)).toBe("auth-expired");
    expect(claude("Invalid API key · Please run /login")).toBe("auth-expired");
    expect(claude("OAuth token has expired. Please obtain a new token or refresh your existing token.")).toBe("auth-expired");
    // An API key the provider refuses, on an API-key account.
    const revoked = ["API Error: 401", JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })].join(" ");
    expect(classifyTerminal({ terminal: { failed: true, text: revoked, code: null } })).toBe("auth-expired");
    expect(classifyTerminal({ terminal: { failed: true, text: "The API key is revoked", code: null } })).toBe("auth-expired");
    // Codex's typed failure terminal and its plain 401.
    expect(classifyTerminal({ terminal: { failed: true, text: "unexpected status 401 Unauthorized: Missing bearer or basic authentication in header", code: null } })).toBe("auth-expired");
    // A CLI that is not logged in exits within seconds before its stream starts: its stderr counts.
    expect(classifyTerminal({ terminal: null, earlyExit: "Not logged in. Run `codex login` first." })).toBe("auth-expired");
  });

  test("an ordinary failure still classifies exactly as before", () => {
    expect(claude("The tests failed: 3 assertions did not hold.")).toBe("not-exhausted");
    expect(classifyTerminal({ terminal: { failed: true, text: "You've hit your usage limit. Try again later.", code: "usage_limit_reached" } })).toBe("not-exhausted");
    expect(claude("anything", false)).toBe("unknown");
    expect(classifyTerminal({ terminal: null })).toBe("unknown");
    // Early-exit words that are not about signing in change nothing.
    expect(classifyTerminal({ terminal: null, earlyExit: "error: unknown option --frobnicate" })).toBe("unknown");
    expect(isAuthFailure("process exited with code 1 after 401 lines of output were written")).toBe(false);
  });

  test("a build's own output about logins and 401s is never the agent's sign-in", () => {
    // What an agent building a login feature, or its tests, prints (review H2).
    for (const text of ["Please log in", "Please login to continue", "user is not logged in", "status: 401", "HTTP 401 returned from /api/me",
      "received 401 Unauthorized", "run codex login first", "expected the page to say Please sign in"]) {
      expect(isAuthFailure(text), text).toBe(false);
    }
    // Early exit reads stderr and plain lines, never a JSON event's command output.
    expect(classifyTerminal({ terminal: null, earlyExit: "3 failed: Please log in expected" })).toBe("unknown");
  });
});

describe("sign-in pauses", () => {
  let store: Store;
  let serial = 0;
  const setup = (file: string) => {
    store = openStore(file);
    register(store, { name: RUNNER, host: "test", capacity: 9, repos: [REPO], now: T0, newToken: () => `tok-${RUNNER}` });
    // The instance operator: sign-in messages are addressed to them.
    expect(addApprover(store, "alex", T0).ok).toBe(true);
    serial = 0;
  };
  beforeEach(() => setup(":memory:"));
  const dirs: string[] = [];
  const scratch = () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pond-")));
    dirs.push(root);
    return root;
  };
  afterEach(() => {
    store.close();
    for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** An open, claimed builder attempt on `provider` for a placed task. */
  const attempt = (taskId: string, provider = "claude", role: "builder" | "planner" = "builder", worktree = "/w") => {
    if (store.getTask(taskId) === null) store.createTask({ id: taskId, title: taskId }, T0);
    const ref = store.refFor("built-in", taskId).id;
    store.placeTask(ref, REPO);
    const lease = `lease-${++serial}`;
    const took = acquire(store, ref, RUNNER, { now: T0, token: `tok-${RUNNER}`, newLeaseId: () => lease, ttlMs: TTL });
    if (!took.ok) throw new Error(`claim refused: ${took.reason}`);
    const runId = store.startRun({ taskRef: ref, leaseId: lease, runner: RUNNER, branch: "b", worktree, provider, role, ...legacy(provider, role === "planner" ? "plan" : "build"), now: T0 });
    return { ref, lease, runId };
  };
  const failAuth = (taskId: string, provider = "claude", now = at(1_000)) => {
    const one = attempt(taskId, provider);
    store.stampTerminalClass(one.runId, "subscription", "auth-expired");
    const sealed = finalize(store, one.lease, { kind: "failure", runId: one.runId, taskId, failureClass: "unknown", message: CLAUDE_EXPIRED, worktree: "/w", now });
    return { ...one, sealed };
  };
  const authNotices = () => store.handle.prepare("SELECT dedupe_key, kind, subject, body FROM notification WHERE kind IN ('auth-expired', 'auth-restored') ORDER BY id").all();

  const fixtureFence = () => ({
    databaseFile: join(scratch(), "orders.db"), worktree: null, boundary: null, binding: null,
    runFolders: runFolders(null), poolRoots: [],
  });
  test.each([
    ["plan", "plan", "token"], ["Linux plan", "plan", "file"], ["plan correction", "repair", "token"], ["scout", "plan", "token"],
    ["investigation", "build", "token"], ["build", "build", "keychain"], ["repair", "repair", "keychain"],
    ["review", "review", "keychain"], ["Direct Chat", "direct", "keychain"], ["Flexible thread", "thread", "relay"],
    ["Lead", "lead", "owner"], ["flow draft and skill", "flow", "owner"], ["helper", "helper", "owner"],
    ["sizing", "size", "owner"], ["web search", "web", "token"], ["eval grade", "grade", "local"],
  ] as const)("Claude sign-in for %s", async (name, phase, source) => {
    const token = "fixture-current-access";
    const read = () => JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: "fixture-private-refresh", expiresAt: at(600_000).getTime() } });
    const request = { model: "sonnet", prompt: "Describe the pond.", timeoutMs: 1_000 };
    const calls: RunOptions[] = [];
    const capture = async (_file: string, args: readonly string[], options: RunOptions = {}) => {
      expect(JSON.stringify(args)).not.toContain(token);
      expect(JSON.stringify(options)).not.toContain("fixture-private-refresh");
      calls.push(options);
      return { ...OK, code: 1 };
    };
    if (phase === "grade") {
      // A grade runs a local oracle. It must never be granted a provider sign-in.
      expect(fenceFor("check", fixtureFence()).fenceGrants.guard?.keychain).toBe(false);
      return;
    }
    if (phase === "thread") {
      const launch = flexibleAgentLaunch("claude", "full", { model: request.model, relay: { url: "http://127.0.0.1:9999", token }, configHome: "/fixture" });
      expect(launch.ok && launch.spec.env["ANTHROPIC_AUTH_TOKEN"] === token).toBe(true);
      return;
    }
    if (phase === "web") {
      const web = openStore(fixtureFence().databaseFile);
      try {
        await searchWeb(web, { question: request.prompt, approver: "alex", now: T0 }, {
          clock: () => T0, runner: capture, locate: name => name === "claude" ? "/fixture/claude" : null,
          claudeToken: now => claudeAccessToken(now, { platform: "darwin", read }),
          startProxy: async () => ({ url: "http://127.0.0.1:9999", close: async () => {} }),
        });
        expect(calls.length).toBe(1);
        expect(calls[0]?.fenceGrants?.guard?.agent).toBe("claude");
        expect(resolveChildEnv(calls[0]!)?.["CLAUDE_CODE_OAUTH_TOKEN"] === token).toBe(true);
      } finally { web.close(); }
      return;
    }
    if (phase === "flow") await claudeDraftRunner(capture)(request);
    else if (phase === "helper") await claudeTurnRunner(capture)(request);
    else if (phase === "size") await claudeSizer(capture)({ title: request.prompt }, new AbortController().signal);
    else if (phase === "lead") await performSubscriptionLeadRequest({
      ...request, provider: "claude-subscription", system: "Help", dataDocument: "{}", tools: [], history: [],
    }, capture, () => "/fixture/claude");
    else {
      const readOnly = phase === "plan" || name === "plan correction" || name === "investigation";
      const guard = fenceFor(phase === "review" ? "review" : "build", { ...fixtureFence(), provider: "claude", readOnlyCheckout: readOnly }).fenceGrants.guard;
      expect(guard?.keychain).toBe(source === "keychain");
      if (phase === "direct") {
        const root = scratch(), stateRoot = join(root, "state"), repo = join(root, "pond");
        const clone = join(stateRoot, "clone"), gitDir = join(stateRoot, "git");
        for (const path of [repo, clone, gitDir]) mkdirSync(path, { recursive: true });
        store.close();
        setup(join(stateRoot, "orders.db"));
        const chat = await directChatFence(store)({ stateRoot, repo, clone, gitDir });
        if (!macosFenceAvailable() && !linuxFenceAvailable()) expect("problem" in chat).toBe(true);
        else {
          if (!("launch" in chat)) throw Error("Direct Chat did not prepare its fence");
          try { expect(chat.launch.fenceGrants.guard?.keychain).toBe(true); }
          finally { await chat.close(); }
        }
        return;
      }
      let worktree: string | undefined;
      if (name === "plan" || name === "build") {
        const root = scratch();
        store.close();
        setup(join(root, "state", "orders.db"));
        worktree = boundCheckout(store, join(root, "pond"), join(root, "checkout"), "b");
      }
      const { runId } = attempt("juniper", "claude", "builder", worktree);
      await invokeAgent(store, runId, { provider: "claude", model: null }, { ...ASK, phase }, {
        runner: capture, clock: () => T0, readOnlyWorkspace: readOnly && phase !== "plan",
        claudeSignIn: { platform: source === "file" ? "linux" : "darwin", read },
      });
      expect(calls.length).toBe(1);
      if (worktree && (macosFenceAvailable() || linuxFenceAvailable())) expect(calls[0]?.fenceGrants?.guard?.keychain).toBe(source === "keychain");
      const env = withSandboxEnv(resolveChildEnv(calls[0]!), {}, true);
      expect(env?.["CLAUDE_CODE_OAUTH_TOKEN"] === token).toBe(source === "token");
      expect(isCredentialEnvName("CLAUDE_CODE_OAUTH_TOKEN")).toBe(true);
      return;
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]?.own).toBeDefined();
    expect(calls[0]?.fence).toBeUndefined();
  });

  test("a provider error cannot echo the launch token into events or saved output", async () => {
    const token = "fixture-access-pond";
    const seen: unknown[] = [];
    const result = await runClaudeStreamJsonl(process.execPath, ["-e", `
      const value = ["fixture", "access", "pond"].join("-");
      process.stderr.write("refused " + value);
      process.stdout.write(JSON.stringify({type:"result", is_error:true, result:"refused " + value}));
    `], { env: { CLAUDE_CODE_OAUTH_TOKEN: token }, onStreamEvent: event => seen.push(event) });
    expect(seen).toHaveLength(1);
    expect(result.stderr).toBe("refused [redacted]");
    expect(JSON.stringify([seen, result]).includes(token)).toBe(false);
    const large = await runClaudeStreamJsonl(process.execPath, ["-e", `
      const value = ["fixture", "access", "pond"].join("-");
      process.stdout.write(JSON.stringify({type:"result", result:value + "x".repeat(${JSONL_EVENT_HARD_CAP})}));
    `], { env: { CLAUDE_CODE_OAUTH_TOKEN: token } });
    const receipt = JSON.parse(JSON.parse(large.stdout).result);
    expect(receipt.prefixBytes === 0 && receipt.prefixBase64 === "").toBe(true);
  });

  test("a command granted sign-ins can reuse them but buffered output, live chunks and binary sinks cannot echo them", async () => {
    const token = "fixture-access-pond";
    for (const binary of [false, true]) {
      let out = "", err = "";
      const result = await run(process.execPath, ["-e", `
        const value = process.env.CLAUDE_CODE_OAUTH_TOKEN;
        if (!value || process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR) process.exit(1);
        for (const stream of [process.stdout, process.stderr]) {
          stream.write("before " + value.slice(0, 8), () => setImmediate(() => stream.end(value.slice(8) + value + " after")));
        }
      `], {
        processGroup: true, own: {}, env: { CLAUDE_CODE_OAUTH_TOKEN: token },
        onStdout: chunk => { out += chunk; }, onStderr: chunk => { err += chunk; },
        ...(binary ? { pipes: { stdout: new Writable({ write(chunk, _encoding, done) { out += String(chunk); done(); } }) } } : {}),
      });
      const safe = "before [redacted][redacted] after";
      expect(result.code).toBe(0);
      expect(out === safe && err === safe && result.stderr === safe && result.stdout === (binary ? "" : safe)).toBe(true);
    }
  });

  const savedLogin = (expires: number) => JSON.stringify({ claudeAiOauth: {
    accessToken: expires > 0 ? "fresh-access" : "stale-access", expiresAt: at(expires).getTime(),
  } });

  test.each([[-1, true], [-1, false], [1, false]] as const)(
    "Claude plans only if the saved sign-in is fresh after one request (expires in %i ms, renewed=%s)", async (expires, renewed) => {
      const { runId, lease, ref } = attempt("sequoia", "claude", "planner");
      let renewals = 0;
      let started = false;
      const result = await invokeAgent(store, runId, { provider: "claude", model: null }, { ...ASK, phase: "plan" }, {
        clock: () => T0, claudeSignIn: {
          platform: "darwin",
          read: () => savedLogin(renewed && renewals ? 600_000 : expires),
          renew: async (_signal, args) => {
            expect((store.handle as { isTransaction?: boolean }).isTransaction).toBe(false);
            const value = (flag: string) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
            expect(value("-p") === "OK" && value("--model") === "haiku" && value("--max-turns") === "1").toBe(true);
            expect(value("--tools") === "" && value("--mcp-config") === '{"mcpServers":{}}').toBe(true);
            expect(["--restricted", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"].every(flag => args.includes(flag))).toBe(true);
            expect(value("--setting-sources") === "" && value("--settings") === '{"disableAllHooks":true}').toBe(true);
            renewals++;
            return renewed ? OK : { ...OK, code: 1, stderr: "OAuth token revoked" };
          },
        },
        runner: async (_file, _args, options) => {
          started = true;
          expect(resolveChildEnv(options!)?.["CLAUDE_CODE_OAUTH_TOKEN"] === "fresh-access").toBe(true);
          return OK;
        },
      });
      expect(renewals).toBe(expires > 0 ? 0 : 1);
      expect(started).toBe(renewed || expires > 0);
      if (!renewed && expires <= 0) {
        const message = "Claude needs you to sign in again.";
        expect(result).toMatchObject({ kind: "refused", reason: "provider-init", diagnostic: message });
        expect(store.getRun(runId)).toMatchObject({ providerStartedAt: null, terminalClass: "auth-expired" });
        expect(finalize(store, lease, { kind: "plan-failure", runId, taskId: "sequoia", failure: "failure", message, now: at(5_000) }))
          .toMatchObject({ ok: true, disposition: "auth-expired" });
        expect(store.refForId(ref)?.planStrikes).toBe(0);
        expect(authNotices()).toMatchObject([{ subject: message, body: "Tasks resume automatically when Claude responds." }]);
      }
    });

  test.each([
    ["offline", { code: 1, stderr: "Failed to authenticate: OAuth network offline" }],
    ["plan limit", { code: 1, stderr: "You hit your plan limit" }],
    ["timeout", { code: 124, timedOut: true, stdout: CLAUDE_EXPIRED }],
    ["guard refusal", { code: 126, stderr: CLAUDE_EXPIRED }],
    ["missing program", { code: 127, notFound: true }],
    ["unchanged sign-in", { code: 0, stdout: CLAUDE_EXPIRED }],
  ] as const)("renewal failure is retried without a sign-in notice for %s", async (_why, reply) => {
    const { runId, lease } = attempt("alder", "claude", "planner");
    let requests = 0;
    const result = await invokeAgent(store, runId, { provider: "claude", model: null }, { ...ASK, phase: "plan" }, {
      clock: () => T0, claudeSignIn: {
        platform: "darwin", read: () => savedLogin(-1), renew: async () => { requests++; return { ...OK, ...reply }; },
      }, runner: async () => { throw Error("unexpected launch"); },
    });
    expect(requests).toBe(1);
    expect(result).toMatchObject({ kind: "refused", reason: "provider-init" });
    expect(store.getRun(runId)).toMatchObject({ providerStartedAt: null, terminalClass: null });
    expect(finalize(store, lease, { kind: "plan-failure", runId, taskId: "alder", failure: "failure",
      message: result.kind === "refused" ? result.diagnostic ?? "" : "", now: at(1_000) })).toMatchObject({ disposition: "backoff" });
    expect(authPauseOf(store, "claude")).toBeNull();
    expect(authNotices()).toHaveLength(0);
  });

  test("a plan refused because Claude's sign-in can't be read says so on the task, while it waits and once it stops", async () => {
    const refuse = async (taskId: string) => {
      const one = attempt(taskId, "claude", "planner");
      const result = await invokeAgent(store, one.runId, { provider: "claude", model: null }, { ...ASK, phase: "plan" }, {
        clock: () => T0, claudeSignIn: { platform: "darwin", read: () => null }, runner: async () => { throw Error("unexpected launch"); },
      });
      expect(result).toMatchObject({ kind: "refused", reason: "provider-init" });
      return finalize(store, one.lease, { kind: "plan-failure", runId: one.runId, taskId, failure: "failure", code: "provider-init",
        message: result.kind === "refused" ? result.diagnostic ?? "" : "", now: at(1_000) });
    };
    expect(await refuse("t-wait")).toMatchObject({ disposition: "backoff" });
    expect(planBackoffFor(store, "t-wait", at(2_000))?.line)
      .toMatch(/^Last plan attempt failed · Toolroll couldn’t read your Claude sign-in from .+\. Toolroll tries the plan again soon\.$/);
    // The last strike: planning stops and waits for a person.
    store.handle.prepare("UPDATE task_ref SET plan_strikes = 2 WHERE id = ?").run(store.refFor("built-in", "t-stop").id);
    expect(await refuse("t-stop")).toMatchObject({ disposition: "exhausted" });
    expect(planStoppedFor(store, "t-stop")?.line)
      .toMatch(/^Planning stopped after 3 failed attempts in a row: Toolroll couldn’t read your Claude sign-in from .+\.$/);
  });

  test("two stores share an independent renewal, cooldown and recovery after an abandoned lease", async () => {
    const file = fixtureFence().databaseFile;
    const a = openStore(file), b = openStore(file);
    const begun = Promise.withResolvers<AbortSignal>(), finish = Promise.withResolvers<void>();
    const stop = new AbortController();
    const key = "renew:claude:subscription";
    let requests = 0, fresh = false, time = 0;
    const clock = () => at(time);
    const login = (db: Store, signal?: AbortSignal) => claudeAccessToken(clock(), {
      platform: "darwin", store: db, clock, ...(signal ? { signal } : {}),
      read: () => savedLogin(fresh ? 600_000 : -1),
      renew: async own => {
        if (++requests === 1) { begun.resolve(own); await finish.promise; fresh = true; }
        else throw Error("offline");
      },
    });
    try {
      const first = login(a, stop.signal);
      const own = await begun.promise;
      stop.abort();
      expect(await first).toBeNull();
      expect(own.aborted).toBe(false);
      expect(b.serviceCursor(key)).toBe(1);
      time = 31_000;
      const second = login(b);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(requests).toBe(1);
      finish.resolve();
      expect(await second === "fresh-access").toBe(true);
      expect(b.serviceCursor(key)).toBe(2);
      fresh = false;
      time += 59_999;
      await login(b);
      expect(requests).toBe(1);
      time++;
      await login(b);
      await login(a);
      expect(requests).toBe(2);
      a.setServiceCursor(key, 5, clock());
      time += 35_001;
      await login(b);
      expect(a.serviceCursor(key)).toBe(8);
      expect(requests).toBe(3);
    } finally { finish.resolve(); a.close(); b.close(); }
  });

  test("two launches share one renewal and each reads the saved result", async () => {
    const bothReading = Promise.withResolvers<void>();
    let reads = 0, requests = 0, started = 0;
    let fresh = false;
    const plan = (task: string) => invokeAgent(store, attempt(task, "claude", "planner").runId,
      { provider: "claude", model: null }, { ...ASK, phase: "plan" }, {
        clock: () => T0,
        claudeSignIn: {
          platform: "darwin",
          read: () => {
            if (++reads === 2) bothReading.resolve();
            return savedLogin(fresh ? 600_000 : -1);
          },
          renew: async () => { requests++; await bothReading.promise; fresh = true; },
        },
        runner: async (_file, _args, options) => {
          if (resolveChildEnv(options!)?.["CLAUDE_CODE_OAUTH_TOKEN"] === "fresh-access") started++;
          return OK;
        },
      });
    await Promise.all([plan("cedar"), plan("birch")]);
    expect({ requests, reads, started }).toEqual({ requests: 1, reads: 4, started: 2 });
  });

  test.each(["signal", "task"])("Stop by %s during renewal stops waiting without launching a plan or reporting a refusal", async source => {
    const { runId, ref } = attempt("linden", "claude", "planner");
    const stop = new AbortController();
    const renewing = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    let started = false;
    const pending = invokeAgent(store, runId, { provider: "claude", model: null }, { ...ASK, phase: "plan" }, {
      clock: () => T0, signal: stop.signal,
      claudeSignIn: {
        platform: "darwin", read: () => savedLogin(-1),
        renew: async signal => { renewing.resolve(signal); await finish.promise; },
      },
      runner: async () => { started = true; return OK; },
    });
    const signal = await renewing.promise;
    if (source === "signal") stop.abort();
    else expect(store.requestRunStop({ runId, taskRef: ref, by: "alex", via: "web" }, at(10)).ok).toBe(true);
    expect(await pending).toMatchObject({ kind: "refused", reason: "stopped" });
    expect(signal.aborted).toBe(false);
    finish.resolve();
    await claudeAccessToken(T0, { store, platform: "darwin", read: () => savedLogin(-1), renew: async () => {} });
    expect(started).toBe(false);
    expect(store.getRun(runId)).toMatchObject({ providerStartedAt: null, terminalClass: null });
    expect(authNotices()).toHaveLength(0);
  });

  test("no outbound body carries an attempt's own words: a planner's backoff, stall and malformed plan, and a failed commit", () => {
    const said = "AGENT-SAID: see /Users/me/shop/notes.md and https://x.example/?token=abc";
    const sent = () => store.handle.prepare("SELECT subject, body FROM notification").all().map(row => `${String(row["subject"])}\n${String(row["body"])}`).join("\n");
    const plan = (taskId: string) => {
      const one = attempt(taskId, "claude", "planner");
      return finalize(store, one.lease, { kind: "plan-failure", runId: one.runId, taskId, failure: "failure", message: said, agentSaid: [said], now: at(1_500) });
    };
    expect(plan("t-plan-1")).toMatchObject({ ok: true, disposition: "backoff" });
    // The last strike: planning stalls.
    store.handle.prepare("UPDATE task_ref SET plan_strikes = 2 WHERE id = ?").run(store.refFor("built-in", "t-plan-2").id);
    expect(plan("t-plan-2")).toMatchObject({ ok: true, disposition: "exhausted" });
    const malformed = attempt("t-plan-3", "claude", "planner");
    expect(finalize(store, malformed.lease, { kind: "plan-failure", runId: malformed.runId, taskId: "t-plan-3", failure: "malformed", message: said, problems: [said], agentSaid: [said], now: at(1_500) })).toMatchObject({ ok: true, disposition: "malformed-incident" });
    // Why it was refused and what the agent said are kept on the run, cleaned, for the person's own Steps only.
    expect(planProblemsOf(store, malformed.runId)?.join("\n")).toMatch(/AGENT-SAID: see \[path\]/);
    expect(agentSaidOf(store, malformed.runId)?.join("\n")).toMatch(/AGENT-SAID/);
    const build = attempt("t-commit");
    expect(finalize(store, build.lease, { kind: "failure", runId: build.runId, taskId: "t-commit", failureClass: "commit-failure", message: said, worktree: "/Users/me/pool/t-commit", now: at(1_000) })).toMatchObject({ ok: true, disposition: "commit-incident" });
    const words = sent();
    expect(words).toContain("The planning attempt stopped");
    expect(words).toContain("The planner's plan failed its checks");
    expect(words).toContain("The commit itself failed");
    expect(words).not.toMatch(/AGENT-SAID|\/Users\/me|token=abc/);
  });

  test("why a plan failed is cleaned before it is cut, so half a key is never kept", () => {
    // Built here, so no key-shaped text sits in the source; it sits across the length the reason is cut to.
    const key = ["AKIA", "Q7ZP2M".repeat(3).slice(0, 16)].join(""), one = attempt("t-plan", "claude", "planner");
    finalize(store, one.lease, { kind: "plan-failure", runId: one.runId, taskId: "t-plan", failure: "failure", message: `${"It stopped. ".repeat(9)}${key} was refused`, now: at(1_500) });
    expect(store.getRun(one.runId)!.reason).toContain("[redacted");
    expect(store.getRun(one.runId)!.reason).not.toContain(key.slice(0, 8));
  });

  test("c2: an auth-expired run takes no strike and no retry, requeues its task, and pauses only its provider", () => {
    const { ref, runId, sealed } = failAuth("t-1");
    expect(sealed).toEqual({ ok: true, disposition: "auth-expired", provider: "claude" });
    expect(store.getRun(runId)).toMatchObject({ outcome: "failed", reason: "auth-expired" });
    expect(store.lookupRef("t-1")?.strikes).toBe(0);
    expect(store.activeHold(ref, at(2_000))).toBeNull();
    expect(store.getTask("t-1")?.state).toBe("queued");
    expect(store.hasLiveClaim(ref, at(2_000))).toBe(false);
    // No retry notice: the incident's own message is the only one.
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM notification WHERE kind = 'build-failed'").get()?.["n"]).toBe(0);
    expect(authPauseOf(store, "claude")).toMatchObject({ provider: "claude", runs: 1 });
    expect(authPauseOf(store, "codex")).toBeNull();

    // The same failure on a planner is not a planning strike either.
    const plan = attempt("t-plan", "claude", "planner");
    store.stampTerminalClass(plan.runId, "subscription", "auth-expired");
    expect(finalize(store, plan.lease, { kind: "plan-failure", runId: plan.runId, taskId: "t-plan", failure: "failure", message: CLAUDE_EXPIRED, now: at(1_500) })).toMatchObject({ ok: true, disposition: "auth-expired" });
    expect(store.refForId(plan.ref)?.planStrikes ?? 0).toBe(0);

    // An ordinary failure beside it still strikes and backs off, as before.
    const other = attempt("t-2", "codex");
    const ordinary = finalize(store, other.lease, { kind: "failure", runId: other.runId, taskId: "t-2", failureClass: "unknown", message: "tests failed", worktree: "/w", now: at(1_000) });
    expect(ordinary).toMatchObject({ ok: true, disposition: "backoff", strikes: 1 });
  });

  test("c2: the task says plainly that the provider needs a sign-in; a task on another provider does not", () => {
    failAuth("t-1");
    store.createTask({ id: "t-codex", title: "codex work" }, T0);
    store.placeTask(store.refFor("built-in", "t-codex").id, REPO);
    const claudeTask = diagnoseTaskDispatch(store, "t-1", at(2_000));
    // No scope on these bare fixture tasks: the pause shows through status and the console banner.
    expect(claudeTask?.code).not.toBe("retry-scheduled");
    const status = installationStatus(store, at(2_000));
    expect(status.signIn).toEqual([{ provider: "claude", reason: "Claude needs you to sign in again", command: "", since: at(1_000).toISOString() }]);
    expect(renderInstallationStatus(status)[0]).toBe("Claude needs you to sign in again.");
    expect(signInNotices(store)).toEqual([{ provider: "claude", title: "Claude needs you to sign in again.", command: "", detail: "", resumeLabel: "Resume Claude", resumeHref: "/providers/claude/resume" }]);
  });

  test("c3: one incident is exactly one outbox notification, however many runs hit it", () => {
    failAuth("t-1", "claude", at(1_000));
    failAuth("t-2", "claude", at(2_000));
    failAuth("t-3", "claude", at(3_000));
    expect(authPauseOf(store, "claude")?.runs).toBe(3);
    expect(authNotices()).toEqual([{
      dedupe_key: "signin:auth-expired:claude:1:alex",
      kind: "auth-expired",
      subject: "Claude needs you to sign in again.",
      body: "Tasks resume automatically when Claude responds.",
    }]);
    // A later incident is a new ordinal: it notifies once again.
    liftAuthPause(store, "claude", "person", "alex", at(4_000));
    failAuth("t-4", "claude", at(5_000));
    failAuth("t-5", "claude", at(6_000));
    expect(authNotices().filter(one => one["kind"] === "auth-expired").map(one => one["dedupe_key"])).toEqual(["signin:auth-expired:claude:1:alex", "signin:auth-expired:claude:2:alex"]);
    // A Codex incident says what to run for Codex.
    failAuth("t-6", "codex", at(7_000));
    expect(authNotices().at(-1)).toMatchObject({ dedupe_key: "signin:auth-expired:codex:1:alex", subject: "Codex needs you to sign in again", body: expect.stringContaining("`codex login`") });
  });

  test("c4: the pause lifts on a person's resume with one resumed message naming how many tasks", () => {
    failAuth("t-1"); failAuth("t-2");
    expect(liftAuthPause(store, "claude", "person", "alex", at(5_000))).toMatchObject({ resumed: 2 });
    expect(authPauseOf(store, "claude")).toBeNull();
    expect(authNotices().at(-1)).toMatchObject({ dedupe_key: "signin:auth-restored:claude:1:alex", kind: "auth-restored", subject: "Claude is signed in again, 2 tasks resumed" });
    // Resuming again is a no-op: no second message.
    expect(liftAuthPause(store, "claude", "person", "alex", at(6_000))).toBeNull();
    expect(authNotices().filter(one => one["kind"] === "auth-restored")).toHaveLength(1);
    store.saveApprover("sam", "s".repeat(64), T0);
    for (const how of ["person", "probe", "run"] as const) {
      failAuth("another-" + how, "claude", at(7_000));
      const alerts = () => store.listNotifications().filter(one => one.kind === "auth-expired");
      expect(alerts()).toHaveLength(2);
      expect(alerts().map(one => one.recipient)).toEqual(expect.arrayContaining(["alex", "sam"]));
      liftAuthPause(store, "claude", how, "alex", at(8_000));
      expect(alerts()).toEqual([]);
    }
    expect(store.handle.prepare("SELECT action FROM action_ledger WHERE actor = 'alex'").all().map(one => one["action"])).toContain("resumed Claude after a sign-in pause");
  });

  test("c4: a sign-in check lifts it only after one saw the provider signed out", () => {
    failAuth("t-1");
    // A check that says "connected" while runs fail to refresh proves nothing yet.
    expect(noteSignInProbe(store, "claude", "connected", at(2_000))).toBeNull();
    expect(authPauseOf(store, "claude")).not.toBeNull();
    expect(noteSignInProbe(store, "claude", "signed-out", at(3_000))).toBeNull();
    // Every later check says the same. That is no news, so a page being read then is still current.
    const revision = workspaceRevisionOf(store.handle).current();
    expect(noteSignInProbe(store, "claude", "signed-out", at(3_500))).toBeNull();
    expect(workspaceRevisionOf(store.handle).current()).toBe(revision);
    expect(noteSignInProbe(store, "claude", "connected", at(4_000))).toEqual({ resumed: 1 });
    expect(authPauseOf(store, "claude")).toBeNull();
    expect(authNotices().filter(one => one["kind"] === "auth-restored").map(one => one["subject"])).toEqual(["Claude is signed in again, 1 task resumed"]);
  });

  test("c1+c4: the gateway stamps auth-expired from the run itself, and the next working run lifts the pause", async () => {
    const keyHome = mkdtempSync(join(tmpdir(), "so-auth-home-"));
    const first = attempt("t-1");
    const failed = await invokeAgent(store, first.runId, { provider: "claude", model: null }, ASK, {
      keyHome,
      runner: async () => ({ ...OK, code: 1, stdout: JSON.stringify({ is_error: true, subtype: "error_during_execution", result: CLAUDE_EXPIRED }) }),
    });
    // The failed terminal may also refuse the handoff; either way the class is stamped first.
    expect(["ran", "refused"]).toContain(failed.kind);
    expect(store.getRun(first.runId)?.terminalClass).toBe("auth-expired");
    // A run that dies in seconds with nothing but stderr is read too.
    const quiet = attempt("t-2");
    await invokeAgent(store, quiet.runId, { provider: "claude", model: null }, ASK, {
      keyHome,
      runner: async () => ({ ...OK, code: 1, stderr: "Invalid API key · Please run /login" }),
    });
    expect(store.getRun(quiet.runId)?.terminalClass).toBe("auth-expired");
    // An ordinary quiet failure is not.
    const plain = attempt("t-3");
    await invokeAgent(store, plain.runId, { provider: "claude", model: null }, ASK, { keyHome, runner: async () => ({ ...OK, code: 1, stderr: "segmentation fault" }) });
    expect(store.getRun(plain.runId)?.terminalClass).not.toBe("auth-expired");

    finalize(store, first.lease, { kind: "failure", runId: first.runId, taskId: "t-1", failureClass: "unknown", message: CLAUDE_EXPIRED, worktree: "/w", now: at(1_000) });
    expect(authPauseOf(store, "claude")).not.toBeNull();
    const worked = attempt("t-4");
    await invokeAgent(store, worked.runId, { provider: "claude", model: null }, ASK, {
      keyHome,
      runner: async () => ({ ...OK, stdout: JSON.stringify({ result: "done", subtype: "success", is_error: false }) }),
      clock: () => at(9_000),
    });
    expect(authPauseOf(store, "claude")).toBeNull();
    expect(openAuthPauses(store)).toEqual([]);
    expect(authNotices().filter(one => one["kind"] === "auth-restored").map(one => one["subject"])).toEqual(["Claude is signed in again, 1 task resumed"]);
    rmSync(keyHome, { recursive: true, force: true });
  });

  test.each(["new answer", "live answer", "stale live answer", "refreshed answer", "older answer", "other login", "only started"])(
    "a refused plan checks for another working sign-in: %s", async evidence => {
      const plan = attempt("willow", "claude", "planner");
      store.stampProviderStart(plan.runId, at(2_000));
      store.stampTerminalClass(plan.runId, "subscription", "auth-expired");
      const build = attempt("pine");
      const settle = () => finalize(store, plan.lease, {
        kind: "plan-failure", runId: plan.runId, taskId: "willow", failure: "failure", message: "OAuth token revoked", now: at(5_000),
      });
      const local = evidence === "live answer" || evidence === "new answer" || evidence === "refreshed answer";
      let now = ["older answer", "stale live answer", "refreshed answer"].includes(evidence) ? at(-30_000) : at(3_000);
      if (evidence === "other login") {
        store.stampProviderStart(build.runId, T0);
        store.stampTerminalClass(build.runId, "api-key", "unknown");
        store.finishRun(build.runId, { outcome: "built", now: at(3_000) });
        settle();
      } else {
        await invokeAgent(store, build.runId, { provider: "claude", model: null }, ASK, {
          clock: () => now,
          runner: async (_file, _args, options) => {
            if (!["older answer", "new answer"].includes(evidence)) {
              const answer = () => options?.onStreamEvent?.({ type: "assistant", message: { usage: { output_tokens: 9 } } });
              if (evidence !== "only started") answer();
              if (evidence === "refreshed answer") { now = at(3_000); answer(); }
              settle();
              return { ...OK, code: 1 };
            }
            return { ...OK, stdout: JSON.stringify({ result: "done", subtype: "success", is_error: false }) };
          },
        });
        if (evidence === "older answer" || evidence === "new answer") settle();
      }
      expect(authPauseOf(store, "claude") === null).toBe(local);
      expect(authNotices()).toHaveLength(local ? 0 : 1);
      if (local) {
        expect(diagnoseTaskDispatch(store, "willow", at(6_000))).toMatchObject({
          code: "launch-blocked", detail: expect.stringContaining("Claude refused the sign-in for this task"),
        });
        expect(store.activeHold(build.ref, at(6_000))).toBeNull();
        expect(store.unhold(plan.ref, {}, at(7_000))).toBe(true);
        expect(store.activeHold(plan.ref, at(7_000))).toBeNull();
      }
    },
  );

  test("a paused provider lets one task through as a trial every ten minutes", () => {
    failAuth("t-1", "claude", at(1_000));
    const pause = authPauseOf(store, "claude")!;
    expect(claimAuthTrial(store, pause, at(2_000))).toBeNull();
    expect(claimAuthTrial(store, pause, at(1_000 + AUTH_TRIAL_MS))).not.toBeNull();
    // Only one trial per window, however many tasks ask.
    expect(claimAuthTrial(store, pause, at(1_000 + AUTH_TRIAL_MS + 5_000))).toBeNull();
    expect(claimAuthTrial(store, pause, at(1_000 + 2 * AUTH_TRIAL_MS))).not.toBeNull();
    // A trial that fails the same way stays inside the incident: nobody is told twice.
    failAuth("t-2", "claude", at(1_000 + 2 * AUTH_TRIAL_MS + 1_000));
    expect(authNotices().filter(one => one["kind"] === "auth-expired")).toHaveLength(1);
  });

  test("every road beside the queue asks the same gate: it waits, noted on its task, until the trial or the sign-in lets it go", () => {
    failAuth("t-1", "claude", at(1_000));
    store.createTask({ id: "t-review", title: "a follow-up on the same provider" }, T0);
    const waiting = store.refFor("built-in", "t-review").id;
    const note = () => store.handle.prepare("SELECT auth_wait_pause FROM task_ref WHERE id = ?").get(waiting)?.["auth_wait_pause"];
    // Paused: it waits (no failure, no retry of its own), and the task says why.
    expect(signInGate(store, ["claude"], at(2_000), waiting).waiting).toMatchObject({ provider: "claude" });
    expect(authWaitOf(store, waiting)).toMatchObject({ provider: "claude" });
    // Another provider is not held.
    expect(signInGate(store, ["codex"], at(2_000)).waiting).toBeNull();
    // The one trial goes ahead and clears its note; the next asker waits again.
    expect(signInGate(store, ["claude"], at(1_000 + AUTH_TRIAL_MS), waiting).waiting).toBeNull();
    expect(note()).toBeNull();
    expect(signInGate(store, ["claude"], at(1_000 + AUTH_TRIAL_MS + 1_000), waiting).waiting).not.toBeNull();
    // A person's resume lets everything go; a note left behind names a lifted pause and says nothing.
    liftAuthPause(store, "claude", "person", "alex", at(1_000 + AUTH_TRIAL_MS + 2_000));
    expect(authWaitOf(store, waiting)).toBeNull();
    expect(signInGate(store, ["claude"], at(1_000 + AUTH_TRIAL_MS + 3_000), waiting).waiting).toBeNull();
    expect(note()).toBeNull();
  });

  test("a trial whose claim then fails is given back: the next pass takes it instead of waiting ten minutes", () => {
    failAuth("t-1", "claude", at(1_000));
    const trialTime = () => store.handle.prepare("SELECT last_trial_at FROM provider_auth_pause WHERE provider = 'claude'").get()?.["last_trial_at"];
    const first = at(1_000 + AUTH_TRIAL_MS);
    // The trial is taken; the task's claim then fails (capacity, a lease held elsewhere), so it is given back.
    const lost = signInGate(store, ["claude"], first);
    expect(lost.waiting).toBeNull();
    expect(trialTime()).toBe(first.toISOString());
    store.transact(() => {
      lost.giveBack();
      answerTo(() => ["after refund"], () => true);
    });
    expect(trialTime()).toBeNull();
    // Giving back twice changes nothing.
    lost.giveBack();
    expect(trialTime()).toBeNull();
    // The next pass, seconds later, still has its trial.
    const next = signInGate(store, ["claude"], at(1_000 + AUTH_TRIAL_MS + 5_000));
    expect(next.waiting).toBeNull();
    // Kept this time: the window closes behind it.
    expect(signInGate(store, ["claude"], at(1_000 + AUTH_TRIAL_MS + 6_000)).waiting).toMatchObject({ provider: "claude" });
    // A second trial given back restores the earlier trial time, not an empty one.
    const later = claimAuthTrial(store, authPauseOf(store, "claude")!, at(1_000 + 3 * AUTH_TRIAL_MS))!;
    expect(later.previous).toBe(at(1_000 + AUTH_TRIAL_MS + 5_000).toISOString());
    giveBackAuthTrial(store, later);
    expect(trialTime()).toBe(at(1_000 + AUTH_TRIAL_MS + 5_000).toISOString());
    // With nothing paused there is nothing to give back.
    liftAuthPause(store, "claude", "person", "alex", at(1_000 + 3 * AUTH_TRIAL_MS + 1_000));
    const free = signInGate(store, ["claude"], at(1_000 + 3 * AUTH_TRIAL_MS + 2_000));
    expect(free.waiting).toBeNull();
    expect(() => free.giveBack()).not.toThrow();
  });

  test("a refusal during renewal spends the trial even though the planner never started", () => {
    failAuth("larch");
    const task = attempt("hazel", "claude", "planner");
    const due = 1_000 + AUTH_TRIAL_MS;
    const gate = signInGate(store, ["claude"], at(due), task.ref);
    expect(gate.waiting).toBeNull();
    store.stampTerminalClass(task.runId, "subscription", "auth-expired");
    expect(finalize(store, task.lease, { kind: "plan-failure", runId: task.runId, taskId: "hazel", failure: "failure",
      message: CLAUDE_EXPIRED, now: at(due + 1) })).toMatchObject({ disposition: "auth-expired" });
    gate.settle!(task.runId, at(due + 1));
    expect(signInGate(store, ["claude"], at(due + 2)).waiting?.provider).toBe("claude");
  });

  test("when every trial stops before launch, each task waits out its own interval", () => {
    failAuth("larch");
    const pause = authPauseOf(store, "claude")!;
    const due = 1_000 + AUTH_TRIAL_MS;
    const first = claimAuthTrial(store, pause, at(due))!;
    const next = due + AUTH_TRIAL_MS;
    const refs = ["pine", "spruce"].map(id => {
      store.createTask({ id, title: id }, T0);
      return store.refFor("built-in", id).id;
    });
    for (const ref of refs) {
      const gate = signInGate(store, ["claude"], at(next), ref);
      expect(gate.waiting).toBeNull();
      gate.settle!(null, at(next));
      expect(signInGate(store, ["claude"], at(next + 1), ref).waiting?.id).toBe(pause.id);
    }
    expect(authPauseOf(store, "claude")).toEqual(pause);
    expect(authNotices()).toHaveLength(1);
    const restored = claimAuthTrial(store, pause, at(next + AUTH_TRIAL_MS), refs[0])!;
    expect(restored.previous).toBe(first.takenAt);
    // A late refund cannot erase another task's reservation.
    giveBackAuthTrial(store, first);
    expect(claimAuthTrial(store, pause, at(next + AUTH_TRIAL_MS), refs[1])).toBeNull();
  });

  test("a task re-routed to another provider stops saying it waits on the old provider's sign-in", () => {
    failAuth("t-1", "claude", at(1_000));
    store.createTask({ id: "t-plan", title: "plan it first" }, T0);
    const ref = store.refFor("built-in", "t-plan").id;
    store.placeTask(ref, REPO);
    expect(store.requestPlan(ref, T0).ok).toBe(true);
    const status = () => workIndexPage(store, at(2_000), { principal: "operator", repos: null, includeUnplaced: true }).items.find(one => one.activeTaskId === "t-plan")?.status;
    // An unpinned planner: configuration picked Claude, and the gate left it waiting on Claude's pause.
    expect(signInGate(store, ["claude"], at(2_000), ref).waiting).toMatchObject({ provider: "claude" });
    expect(diagnoseTaskDispatch(store, "t-plan", at(2_000))?.code).toBe("signed-out");
    expect(status()).toMatchObject({ label: "Needs you", detail: expect.stringContaining("Claude needs you to sign in again") });
    // Pinned to Claude, it still waits.
    expect(store.setPlanPins(ref, "claude", null, at(2_000)).ok).toBe(true);
    expect(authWaitOf(store, ref)).toMatchObject({ provider: "claude" });
    expect(status()).toMatchObject({ label: "Needs you", detail: expect.stringContaining("Claude needs you to sign in again") });
    // Re-routed to Codex: the old note no longer speaks for it, in dispatch or the work index.
    expect(store.setPlanPins(ref, "codex", null, at(2_000)).ok).toBe(true);
    expect(authWaitOf(store, ref)).toBeNull();
    expect(diagnoseTaskDispatch(store, "t-plan", at(2_000))?.code).not.toBe("signed-out");
    expect(status()).toMatchObject({ label: "Waiting", detail: "Waiting to plan." });
  });

  test("a run that started before the pause opened does not lift it", () => {
    failAuth("t-1", "claude", at(5_000));
    expect(liftAuthPause(store, "claude", "run", "run #1", at(9_000), at(1_000))).toBeNull();
    expect(authPauseOf(store, "claude")).not.toBeNull();
    expect(liftAuthPause(store, "claude", "run", "run #2", at(9_000), at(6_000))).toMatchObject({ resumed: 1 });
  });

  test("pausing is idempotent inside one incident and never touches another provider", () => {
    const one = attempt("t-1");
    expect(pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: one.runId, taskRef: one.ref, now: T0 }).opened).toBe(true);
    expect(pauseForAuth(store, { provider: "claude", authMode: "subscription", runId: one.runId, taskRef: one.ref, now: T0 }).opened).toBe(false);
    expect(openAuthPauses(store).map(pause => pause.provider)).toEqual(["claude"]);
  });

  test("no coding agent signed in (a first run): the task says so with the one command, and stops saying it once one is", () => {
    store.createTask({ id: "t-first", title: "first task" }, T0);
    const ref = store.refFor("built-in", "t-first").id;
    store.placeTask(ref, REPO);
    store.requestPlan(ref, T0);
    const report = (claude: "missing" | "signed-out" | "ready", codex: "missing" | "signed-out" = "missing") => store.recordProviderReadiness(RUNNER, [
      claude === "ready" ? { provider: "claude", state: "ready", reason: "installed (2.1.300); logged in", probe: "identity" }
        : claude === "signed-out" ? { provider: "claude", state: "unavailable", reason: "`claude auth status` says not logged in", probe: "login" }
        : { provider: "claude", state: "unavailable", reason: "`claude` is not installed on this runner's PATH", probe: "path" },
      codex === "signed-out" ? { provider: "codex", state: "unavailable", reason: "`codex login status` says not logged in", probe: "identity" }
        : { provider: "codex", state: "unavailable", reason: "`codex` is not installed on this runner's PATH", probe: "path" },
      { provider: "openrouter", state: "unavailable", reason: "OPENROUTER_API_KEY is absent from this runner's environment", probe: "key" },
      { provider: "gemini", state: "unavailable", reason: "`gemini` is not installed on this runner's PATH", probe: "path" },
    ], T0);
    const now = at(2_000);
    const statusOf = () => workIndexPage(store, now, { principal: "operator", repos: null, includeUnplaced: true }).items.find(one => one.activeTaskId === "t-first")?.status;
    // A builder that never reported its agents (a fake, an older one): nothing is claimed about sign-in.
    expect(diagnoseTaskDispatch(store, "t-first", now)?.code).toBe("planning-ready");

    // Nothing installed: install Claude Code and sign in, in one command (never a `config set plan` hint).
    report("missing");
    const install = agentlessCommand(false, false);
    expect(install).toMatch(/^npm install -g @anthropic-ai\/claude-code(;| &&) claude auth login$/);
    expect(diagnoseTaskDispatch(store, "t-first", now)).toMatchObject({ code: "signed-out", summary: "No coding agent is signed in", detail: `No coding agent is signed in. Run \`${install}\`, then it starts by itself.` });
    expect(statusOf()).toMatchObject({ detail: `No coding agent is signed in. Run \`${install}\`, then it starts by itself.` });
    // Claude Code installed but signed out: just the sign-in. Only Codex there: its sign-in.
    report("signed-out");
    expect(diagnoseTaskDispatch(store, "t-first", now)?.detail).toBe("No coding agent is signed in. Run `claude auth login`, then it starts by itself.");
    expect(statusOf()?.detail).toBe("No coding agent is signed in. Run `claude auth login`, then it starts by itself.");
    report("missing", "signed-out");
    expect(diagnoseTaskDispatch(store, "t-first", now)?.detail).toBe("No coding agent is signed in. Run `codex login`, then it starts by itself.");
    expect(statusOf()?.detail).toBe("No coding agent is signed in. Run `codex login`, then it starts by itself.");
    // Codex's login check timed out: that proves no sign-out, so no command is recommended on either surface.
    store.recordProviderReadiness(RUNNER, [{ provider: "claude", state: "unavailable", reason: "`claude` is not installed on this runner's PATH", probe: "path" },
      { provider: "codex", state: "unavailable", reason: "`codex login status` timed out", probe: "identity-failed" }], T0);
    expect(diagnoseTaskDispatch(store, "t-first", now)?.summary).not.toBe("No coding agent is signed in");
    expect(statusOf()?.detail ?? "").not.toContain("No coding agent");
    // Models chosen here once and then cleared: a sign-in won't fill them again, so nothing promises a start by itself.
    report("signed-out");
    store.setPhaseConfig("installation", "build", "claude", "claude-sonnet-5-5", "alex", T0);
    expect(store.clearPhaseConfig("installation", "build")).toBe(true);
    const choose = "No coding agent is signed in. Run `claude auth login`, then choose its models in Settings → Models.";
    expect(diagnoseTaskDispatch(store, "t-first", now)?.detail).toBe(choose);
    expect(statusOf()?.detail).toBe(choose);
    // Signed in: the task waits only for its planner again, on every surface.
    report("ready");
    expect(diagnoseTaskDispatch(store, "t-first", now)?.code).toBe("planning-ready");
    expect(statusOf()?.detail).not.toContain("No coding agent");
  });

  test("Claude Code's readiness reads its own login check on a subscription: a clear \"not logged in\" is unavailable, nothing else is", async () => {
    const answers = (auth: { code: number; stdout: string }) => async (file: string, args: readonly string[]) =>
      file !== "claude" ? { code: -1, stdout: "", stderr: "", notFound: true, timedOut: false }
        : args[0] === "--version" ? { code: 0, stdout: "2.1.300 (Claude Code)\n", stderr: "", notFound: false, timedOut: false }
        : { ...auth, stderr: "", notFound: false, timedOut: false };
    const claudeOf = async (auth: { code: number; stdout: string }, mode: "subscription" | "api-key" = "subscription") =>
      (await observeProviderReadiness(answers(auth), {}, ["claude"], undefined, () => mode))[0];
    expect(await claudeOf({ code: 1, stdout: JSON.stringify({ loggedIn: false }) })).toMatchObject({ state: "unavailable", probe: "login" });
    expect(await claudeOf({ code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) })).toMatchObject({ state: "unknown" });
    // An unreadable answer is not a "no": it stays unknown, as before.
    expect(await claudeOf({ code: 2, stdout: "something else" })).toMatchObject({ state: "unknown" });
    // Codex: only its clear "Not logged in" is a sign-out; a check that timed out or failed otherwise proves nothing.
    const codexOf = async (answer: { code: number; stdout?: string; stderr?: string; timedOut?: boolean }) => (await observeProviderReadiness(async (file, args) =>
      file !== "codex" ? { code: -1, stdout: "", stderr: "", notFound: true, timedOut: false }
        : args[0] === "--version" ? { code: 0, stdout: "codex-cli 0.62.0\n", stderr: "", notFound: false, timedOut: false }
        : { stdout: "", stderr: "", notFound: false, timedOut: false, ...answer }, {}, ["codex"]))[0];
    expect(await codexOf({ code: 1, stderr: "Not logged in\n" })).toMatchObject({ state: "unavailable", probe: "identity" });
    expect(await codexOf({ code: -1, timedOut: true })).toMatchObject({ state: "unavailable", probe: "identity-failed", reason: "`codex login status` timed out" });
    expect(await codexOf({ code: 2, stderr: "error: something broke" })).toMatchObject({ state: "unavailable", probe: "identity-failed" });
    // On an API key the login check says nothing about it: never asked, never unavailable for it.
    expect(await claudeOf({ code: 1, stdout: JSON.stringify({ loggedIn: false }) }, "api-key")).toMatchObject({ state: "unknown" });
    // Gemini 0.60.0 outside its attested range. The real 0.60.0 binary was run through the attestation steps
    // and did not pass (docs/CERTIFICATION.md, "Gemini CLI 0.60.0 attestation"). Readiness keeps the
    // prefix that dispatch.ts and lead-capabilities.ts read.
    const [gemini] = await observeProviderReadiness(
      async (file, args) => file !== "gemini" ? { code: -1, stdout: "", stderr: "", notFound: true, timedOut: false }
        : args[0] === "--version" ? { code: 0, stdout: "0.60.0\n", stderr: "", notFound: false, timedOut: false }
        : { code: 1, stdout: "", stderr: "", notFound: false, timedOut: false },
      {},
      ["gemini"],
    );
    expect(gemini).toMatchObject({ state: "unavailable", probe: "version" });
    expect(gemini?.reason).toMatch(/^installed gemini 0\.60\.0 is outside this build's attested range /);
  });
});
