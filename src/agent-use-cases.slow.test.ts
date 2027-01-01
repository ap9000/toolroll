import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { expect, expectTypeOf, test, vi } from "vitest";
import { agents, cases, leads, matrix, page, phases, roles, type Use } from "../test/agent-use-cases.js";
import { answer, brief, done, file, finishedHost, hostedRefusal, now, output, plan, prompt, quote, script, wire, type Wire } from "../test/agent-wire.js";
import { acpParse } from "./acp-client.js";
import { hostExitToExecResult } from "./run-host.js";
import { OPEN_POLICY } from "./policy.js";
import { recordAcpAgentSpawn, runAcpTurn } from "./agent-thread/acp-turn.js";
import { geminiToolModel } from "./agent-thread/gemini-chat.js";
import { geminiWorld } from "../test/gemini-world.js";
import { cleanTempDirs } from "./agent-thread/_test-kit.js";
import { ACP_AGENTS, ACP_PROVIDER_IDS, buildsOnly, isAcpProvider } from "./acp-agents.js";
import { agentUsesOf, detectAgents } from "./agent-detect.js";
import { fenceFor, runFolders, taskBoundary } from "./agent-fence.js";
import { acpTurnLines } from "./agent-thread/acp-turn.js";
import { ChatQueue, STOPPED_QUEUE } from "./agent-thread/chat-queue.js";
import { PI_TOOLS_ENV, readPiToolsFile } from "./pi-tools-extension.js";
import { chatToolRoute } from "./agent-thread/chat-tools.js";
import { DirectChatHost, buildTurnPrompt } from "./agent-thread/direct-host.js";
import { createTimelineBuilder, feedTimelineEvent, finalizeTimelineForClient } from "./agent-thread/direct-timeline.js";
import { buildProviderCommand, directChatHistoryOf, isDirectChatProvider, parseDirectChatLine } from "./agent-thread/providers.js";
import { openSecretCard, askedSecret } from "./agent-thread/secret-entry.js";
import { secretView } from "./agent-thread/secret-answer.js";
import { hasSecretCards } from "./agent-thread/slash-commands.js";
import { splitResultFile } from "./build-result-file.js";
import { brief as buildBrief } from "./builder.js";
import { acquire, finalize } from "./claim.js";
import { ROUTE_PHASES } from "./contracts/handoff.js";
import { PROVIDER_ID_VALUES, providerEffort } from "./contracts/provider.js";
import { composeLeadRequest, performLeadRequest } from "./converse.js";
import { parseDecision, parseHandoff } from "./decision.js";
import { V196_CHAT_PROVIDERS, V196_DIRECT_CHAT_AGENTS } from "./every-agent-schema.js";
import { type ExecResult, type RunOptions, run, runAcpSession } from "./exec.js";
import { classifyTerminal } from "./exhaustion.js";
import { outOfQuota } from "./fallback.js";
import { invokeAgent } from "./invoke.js";
import { DEFAULTS } from "../scripts/fixtures/scripted-provider.mjs";
import { isolatedCodexHome } from "./provider-home.js";
import { readProviderKey, readAuthMode } from "./keys.js";
import { createChildRecorder } from "./live-children.js";
import { createLiveRecorder, HIDDEN_LINE, type LiveRecord } from "./live-records.js";
import { phaseBar, phaseOfRole, PHASES } from "./phase-routing.js";
import { parsePlan } from "./plan.js";
import { PROVIDER_IDS, reportsCost, resolvedEffort, type Phase, type Invocation, type ProviderId } from "./provider.js";
import { AUTH_TRIAL_MS, authWaitOf, providerName, signInGate, signInNotices } from "./provider-auth.js";
import { createConnectionChecker } from "./provider-connection.js";
import { claudeLimitsOf, codexLimitsOf, geminiLimitsOf } from "./provider-limits.js";
import { parseBuildFindings } from "./reviewer.js";
import { register } from "./runner.js";
import { addApprover, propose } from "./scope.js";
import { parseReport, SCOUT_OUTPUT_JSON_SCHEMA } from "./scout-report.js";
import { priceWork } from "./spend.js";
import { addToolTo, toolLaunchFor, validateToolSpec } from "./project-tools.js";
import { steerFolderName } from "./evidence.js";
import { steerCapabilityOf } from "./steer-capabilities.js";
import { openSteerMailbox, pulseSteerMailbox, closeSteerMailbox } from "./steer-mailbox.js";
import { openStore, verifiedAuthor, type Store } from "./store.js";
import { performSubscriptionLeadRequest } from "./subscription-chat.js";

test("the published contracts cover every provider, phase and run role", () => {
  expectTypeOf<(typeof phases)[number]>().toEqualTypeOf<Phase>();
  expect(new Set(Object.values(roles)).size).toBe(Object.keys(roles).length);
  for (const list of [PROVIDER_IDS, PROVIDER_ID_VALUES, V196_DIRECT_CHAT_AGENTS]) expect([...list].sort()).toEqual([...agents].sort());
  expect(Object.keys(ACP_AGENTS).sort()).toEqual([...ACP_PROVIDER_IDS].sort());
  expect(Object.keys(leads).sort()).toEqual([...V196_CHAT_PROVIDERS].sort());
  for (const list of [PHASES, ROUTE_PHASES]) expect([...list].sort()).toEqual([...phases].sort());
  const store = openStore(":memory:");
  try {
    const ddl = String(store.handle.prepare("SELECT sql FROM sqlite_master WHERE name='run'").get()?.sql);
    const allowed = /role\s+IN\s*\(([^)]+)\)/i.exec(ddl)?.[1]?.match(/[a-z]+/g);
    expect(allowed?.sort()).toEqual(Object.keys(roles).sort());
  } finally { store.close(); }
  expect(file("docs/USE_CASES.md")).toBe(page());
});

type Proof = (key: Use, result?: "works" | "gap" | "not offered") => void;
const stamp = now().toISOString();
const thread = "a".repeat(32), turn = "b".repeat(32);
const offer = { http: [], stdio: [{ name: "notes", command: "/bin/false", args: [], env: [] }] };

async function inventory(w: Wire, prove: Proof) {
  const { provider, env, home, bin, acp } = w;
  const check = createConnectionChecker({ env, home, clock: now, verify: async () => { throw Error("Unexpected online check"); },
    probe: (name, args, options) => run("/bin/sh", [join(bin, name), ...args], w.options(options)) });
  // Concurrent database setup can occupy the event loop past detection's deadline.
  // Require the real fixture response first, then let detection read the same
  // checker's result. agent-detect.test.ts covers cold and hung status commands.
  if (provider === "claude" || provider === "codex") {
    expect((await check(provider)).state).toBe("connected");
  }
  const { agents: found } = await detectAgents({ env, home, check, clock: now, acpChecked: id => id === provider });
  expect(found.map(one => one.id).sort()).toEqual([...agents].sort());
  const agent = found.find(a => a.id === provider)!;
  expect(agent.state).toBe(acp && !w.login && provider !== "antigravity" && provider !== "cursor" ? "unknown" : "signed-in");
  const { build, chat } = agentUsesOf(agent, found);
  expect(chat.supported || (provider === "antigravity" && chat.reason?.includes("Gemini"))).toBe(true);
  if (agent.state === "unknown") expect(agent.signIn).toBeTruthy();
  expect(isDirectChatProvider(provider)).toBe(true);
  const offered = phases.filter(p => phaseBar(p, provider) === null).sort();
  expect(build.roles.sort()).toEqual(offered);
  expect(offered).toEqual(phases.filter(p => matrix[provider][p].status !== "not offered").sort());
  prove("detect");
}

// Inspect the native launch policy without starting another sandbox. Read-only plans and reviews have different grants.
function checkAccess(w: Wire, key: Use, readOnly: boolean) {
  const { provider, cwd: worktree, home, root } = w;
  const boundary = taskBoundary({ provider, worktree, home });
  const { fenceGrants, fence } = fenceFor(key === "review" ? "review" : "build", {
    worktree, provider, home, boundary, binding: null, readOnlyCheckout: readOnly,
    databaseFile: join(root, "state", "orders.db"), runFolders: runFolders(null), poolRoots: [],
  });
  expect(fenceGrants.guard?.agent).toBe(provider);
  expect(fenceGrants.guard?.home).toBe(home);
  expect(fenceGrants.guard?.readOnly).toBe(readOnly ? worktree : null);
  for (const relative of w.acp?.home ?? (provider === "claude" ? [".claude/.credentials.json"] : [])) {
    const path = join(home, relative);
    expect(fence.some(parent => path === parent || path.startsWith(parent + sep)), relative).toBe(false);
  }
  if (w.login && (provider === "codex" || provider === "gemini" || provider === "pi")) {
    const original = join(home, w.login);
    expect(fence.some(parent => original === parent || original.startsWith(parent + sep))).toBe(true);
  }
  if (provider === "claude") expect(fenceGrants.guard?.keychain).toBe(!readOnly || key === "review");
}

function attempt(store: Store, w: Wire, task: string, role: "builder" | "planner" | "scout" = "builder", retryAt?: Date) {
  const { provider, model, cwd } = w;
  const at = retryAt ?? now();
  if (!retryAt) store.createTask({ id: task, title: prompt }, at);
  const taskRef = store.refFor("built-in", task).id, leaseId = (retryAt ? "retry-" : "lease-") + task;
  if (!retryAt) store.placeTask(taskRef, cwd, {}, at);
  expect(acquire(store, taskRef, "worker", { now: at, token: "worker-key", newLeaseId: () => leaseId }).ok).toBe(true);
  const base = { taskRef, leaseId, runner: "worker", branch: task, worktree: cwd, provider, model, now: at };
  const route = { routeDigest: "legacy", provider, model, chosen: "legacy" as const };
  const id = store.startRun({ ...base, role, route: { ...route, phase: phaseOfRole(role) } });
  return { id, taskRef, base, route };
}

function invoke(phase: Phase, w: Wire, text: string, resumeSession: string | null = null): Invocation {
  return { phase, brief: text, model: w.model, effort: "high", permissionMode: "acceptEdits", skipPermissions: false, resumeSession };
}

function acpOptions(w: Wire, request: Invocation): RunOptions {
  return w.acp ? { acp: { prompt: request.brief, model: request.model!, expect: { name: "FakeCode", version: "1.0.0" },
    authMethod: w.acp.authMethod ?? null, effort: resolvedEffort(request, w.provider), resumeSession: request.resumeSession, mcpOffer: offer } } : {};
}

async function launch(w: Wire, request: Invocation, body: string, options: RunOptions = {}) {
  const { adapter } = w, stdin = adapter.stdin?.(request);
  const args = adapter.argv(request);
  if (w.acp) {
    expect(adapter.binary).toBe(w.acp.binary);
    expect(JSON.stringify(args) === JSON.stringify(w.acp.argv)).toBe(true);
  }
  const result = await adapter.defaultRunner("/bin/sh", [w.standIn(body), ...args],
    w.options({ ...acpOptions(w, request), ...(stdin === undefined ? {} : { stdin }), ...options }));
  return { result, parsed: adapter.parse(result.stdout) };
}

function checkChoice(w: Wire, args: readonly string[]) {
  const { provider, model } = w;
  const pair = (flag: string, value: string) => args.some((arg, i) => arg === flag && args[i + 1] === value);
  expect(pair(provider === "claude" || provider === "pi" ? "--model" : "-m", model)).toBe(true);
  if (provider === "openrouter") expect(args.some(s => s.includes("openrouter"))).toBe(true);
  if (provider === "pi" || provider === "claude") expect(pair(provider === "pi" ? "--thinking" : "--effort", "high")).toBe(true);
  else expect(pair("-c", 'model_reasoning_effort="high"')).toBe(provider === "codex");
}

const loginCheck = (w: Wire) => {
  if (isAcpProvider(w.provider)) return w.login ? "test -s " + quote(join(w.home, w.login))
    : ACP_AGENTS[w.provider].home.map(path => "test -d " + quote(join(w.home, path))).join(" && ");
  switch (w.provider) {
    case "claude": return 'test -s "$HOME/.claude/.credentials.json"';
    case "codex": return 'test -s "$CODEX_HOME/auth.json"';
    case "openrouter": return 'test "$OPENROUTER_API_KEY" = fixture-only && test ! -f "$CODEX_HOME/auth.json"';
    case "gemini": return 'test -s "$GEMINI_CLI_HOME/.gemini/oauth_creds.json"';
    case "pi": return 'test -s "$PI_CODING_AGENT_DIR/auth.json"';
  }
};

async function taskTurn(store: Store, w: Wire, id: number, request: Invocation, body: string, onStreamEvent?: RunOptions["onStreamEvent"], clock = now) {
  const { provider, adapter, home, cwd, model } = w;
  const readOnlyClaude = provider === "claude" && (request.phase === "plan" || request.readOnly || store.getRun(id)?.role === "planner");
  const login = readOnlyClaude ? 'test "$CLAUDE_CODE_OAUTH_TOKEN" = fixture-current-access' : loginCheck(w);
  const script = login + " || exit 81\n" + body;
  if (buildsOnly(provider)) {
    // Pi and ACP require a nested sandbox at the gateway. Exercise the same adapter, transport and retained record.
    const { result, parsed } = await launch(w, request, script, onStreamEvent ? { onStreamEvent } : {});
    expect(result.code).toBe(0);
    expect(parsed.protocolError).toBeNull();
    expect(parsed.promptConsumed).toBe(true);
    store.stampAgentReportedUsage(id, parsed.agentReportedUsage ?? null);
    if (parsed.tokensIn !== null && parsed.tokensOut !== null) store.recordUsage(id, { tokensIn: parsed.tokensIn, tokensOut: parsed.tokensOut });
    return parsed;
  }
  const result = await invokeAgent(store, id, { provider, model }, request, {
    cwd, keyHome: home, clock, useRunHost: false, ...(onStreamEvent ? { onStreamEvent } : {}),
    ...(readOnlyClaude ? { claudeSignIn: { platform: "darwin" as const, read: () => JSON.stringify({
      claudeAiOauth: { accessToken: "fixture-current-access", refreshToken: "fixture-private-refresh", expiresAt: clock().getTime() + 600_000 },
    }) } } : {}),
    versionProbe: () => w.buffered("echo 0.57.0"),
    runner: (_file, args, options) => {
      checkChoice(w, args);
      if (readOnlyClaude) {
        expect(JSON.stringify(options).includes("fixture-private-refresh")).toBe(false);
        expect(args.some(arg => arg.includes("fixture-current-access"))).toBe(false);
      }
      return adapter.defaultRunner("/bin/sh", [w.standIn(script), ...args], w.options(options));
    },
  });
  if (result.kind !== "ran") throw Error(result.reason);
  expect(result.outcome.code).toBe(0);
  return result.outcome;
}

async function build(store: Store, w: Wire, prove: Proof) {
  const { provider, cwd } = w;
  const a = attempt(store, w, "build");
  const mailbox = openSteerMailbox(cwd, steerFolderName(), a.id, a.taskRef, "1234567890abcdef")!;
  expect(steerCapabilityOf(store, a.id, now())?.send).toBe("mailbox");
  const opts = { base: cwd, commands: true, clock: now };
  const children = createChildRecorder(opts), recorder = createLiveRecorder({ ...opts, onStep: children.parentStep.bind(children) });
  const records: LiveRecord[] = [], helpers: unknown[] = [];
  const hidden = createLiveRecorder({ ...opts, commands: false });
  const privateRecords: LiveRecord[] = [];
  let mailed = false;
  const result = await taskTurn(store, w, a.id, invoke("build", w, brief), w.program("build"), event => {
    if (!mailed) {
      mailed = store.fileSteerNote("build", verifiedAuthor("alex"), "Check examples", now()).ok;
      pulseSteerMailbox(store, mailbox, now(), true);
    }
    records.push(...recorder.observe(event));
    privateRecords.push(...hidden.observe(event));
    helpers.push(...children.observe(event));
  });
  expect(mailed).toBe(true);
  const read = await w.buffered("cd " + quote(mailbox.dir) + "\n/bin/cat 001.json\n/bin/mv 001.json handled/001.json");
  expect(read.code).toBe(0);
  expect(JSON.parse(read.stdout)).toMatchObject({ note: "| Check examples" });
  closeSteerMailbox(store, mailbox, now());
  expect(store.listSteerNotes(a.taskRef)).toMatchObject([{ attachedRun: a.id, ackedAt: stamp }]);
  prove("steer");
  checkAccess(w, "build", false);
  expect(result.sessionId).toBeTruthy();
  const path = join(cwd, done);
  expect(parseHandoff(file(path))).toMatchObject({ ok: true, handoff: { outcome: "succeeded" } });
  prove("build");
  const row = store.getRun(a.id)!;
  if (w.acp) {
    expect(file(w.log).includes("model:fake/model-high")).toBe(true);
    if (provider === "antigravity") expect(file(w.log)).toContain("initialize\nauthenticate\nsession/new");
    const saved = store.handle.prepare("SELECT agent_reported_usage_json AS usage FROM run WHERE id=?").get(a.id);
    expect(JSON.parse(String(saved?.usage))).toMatchObject({ prompt: { inputTokens: 12, outputTokens: 3 } });
    expect(row.tokensIn).toBeNull();
  } else {
    if (provider === "pi") checkChoice(w, w.adapter.argv(invoke("build", w, brief)));
    expect(row.tokensIn).toBeGreaterThan(0);
    expect(row.tokensOut).toBeGreaterThan(0);
  }
  prove("model"); prove("usage");
  prove("effort", providerEffort("high", provider) ? "works" : "not offered");
  if (reportsCost(provider)) expect(row.costUsd).toBeGreaterThan(0);
  else expect(row.costUsd).toBeNull();
  if (!buildsOnly(provider)) {
    store.handle.prepare(`INSERT INTO model_seen (source, id, name, input_usd, output_usd, context, tools, released_at, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, 2, 4, 0, 1, ?, ?, ?)`).run(provider, w.model, w.model, stamp, stamp, stamp);
  }
  const price = priceWork(store.handle, { ...row, billing: "api-key" });
  expect(price.microusd).toBe(row.costUsd !== null ? Math.round(row.costUsd * 1e6)
    : buildsOnly(provider) ? null : row.tokensIn! * 2 + row.tokensOut! * 4);
  store.settleRunSpend(a.id, now());
  const paid = store.handle.prepare("SELECT billing, microusd FROM run_spend WHERE run=?").get(a.id)!;
  expect(paid.microusd).toBe(paid.billing === "subscription" ? 0 : price.microusd);
  prove("cost", price.microusd === null ? "not offered" : "works");
  const command = records.find(r => r.k === "step" && r.kind === "command");
  if (command?.k !== "step") throw Error("No command in the live log");
  expect(command.target).toBe("npm test");
  const completed = records.find(r => r.k === "done" && r.id === command.id);
  expect(completed).toMatchObject({ ok: true, out: expect.arrayContaining(["Tests passed"]) });
  if (provider === "gemini" || provider === "pi") {
    if (completed?.k !== "done") throw Error("Command did not finish");
    expect(completed.out).toHaveLength(20);
    expect(completed.out?.slice(-2)).toEqual([HIDDEN_LINE, "Tests passed"]);
    expect(JSON.stringify(records)).not.toContain("fixture-private");
    expect(privateRecords.find(r => r.k === "step" && r.kind === "command")).not.toHaveProperty("target");
    expect(privateRecords.filter(r => r.k === "done")).toEqual([{ k: "done", id: command.id, at: stamp, ok: true }]);
  }
  prove("commands");
  if (provider === "claude") expect(JSON.stringify(helpers)).toContain("Checked one example");
  prove("helpers", helpers.length ? "works" : "not offered");

  rmSync(path);
  const broken = attempt(store, w, "broken");
  const first = await taskTurn(store, w, broken.id, invoke("build", w, brief), withResult(w, { version: 2, status: "completed" }));
  const bad = parseHandoff(file(path));
  if (bad.ok) throw Error("Expected an incomplete handoff");
  rmSync(path);
  const admitted = store.admitRepair({ ...broken.base, parentRun: broken.id, sessionId: first.sessionId!,
    route: { ...broken.route, phase: "repair" } });
  if (!admitted.ok) throw Error(admitted.problem);
  const correction = invoke("repair", w, bad.problems[0]!.message + "\n" + brief, first.sessionId);
  const fixed = await taskTurn(store, w, admitted.runId, correction, w.program("repair"));
  expect(fixed.sessionId).toBe(first.sessionId);
  expect(parseHandoff(file(path)).ok).toBe(true);
  checkAccess(w, "repair", false);
  if (w.acp) expect(file(w.log)).toContain("session/load");
  prove("repair");
}

// Gemini alone resolves a version-pinned executable on PATH. Keep that temporary change out of concurrent cases.
test.each(agents.filter(id => id === "gemini"))("%s exercises every listed case", contract);
test.concurrent.each(agents.filter(id => id !== "gemini"))("%s exercises every listed case", contract);

async function contract(provider: ProviderId) {
  const w = wire(provider), store = openStore(":memory:");
  const checked = new Set<Use>();
  const prove: Proof = (key, result = "works") => {
    const cell = matrix[provider][key];
    expect(cell.status, provider + " " + key).toBe(result);
    if (cell.status === "works") expect(cell.test).toBe(key);
    checked.add(key);
  };
  try {
    if (provider === "gemini") vi.stubEnv("PATH", w.bin + ":" + process.env.PATH);
    register(store, { name: "worker", host: "test", capacity: 9, repos: [w.cwd], now: now(), newToken: () => "worker-key" });
    await inventory(w, prove);
    await build(store, w, prove);
    await chat(store, w, prove);
    await lead(w, prove);
    await rolesOf(store, w, prove);
    await failures(store, w, prove);
    await question(store, w, prove);
    await tools(store, w, prove);
    expect([...checked].sort()).toEqual([...cases].sort());
  } finally {
    if (provider === "gemini") vi.unstubAllEnvs();
    store.close();
    rmSync(w.root, { recursive: true, force: true });
  }
}

function withResult(w: Wire, result: unknown) {
  return "(" + w.program("build") + ")\n" + output(result) + " > " + done;
}

async function rolesOf(store: Store, w: Wire, prove: Proof) {
  const { provider, home, cwd } = w;
  if (buildsOnly(provider)) {
    for (const key of ["plan", "correction", "scout", "review"] as const) prove(key, "not offered");
    return;
  }
  const a = attempt(store, w, "plan", "planner");
  let session: string | null = null;
  for (const key of ["plan", "correction"] as const) {
    const id = session ? store.startRun({ ...a.base, role: "planner", parentRun: a.id, sessionId: session, route: { ...a.route, phase: "plan" } }) : a.id;
    const request = invoke(session ? "repair" : "plan", w, "You are a PLANNER. Write `" + plan + "`", session);
    const result = await taskTurn(store, w, id, request, w.program("plan"));
    session = result.sessionId;
    store.stampRun(id, { sessionId: session! });
    expect(session).toBeTruthy();
    expect(parsePlan(file(join(cwd, plan))).ok).toBe(true);
    rmSync(join(cwd, plan));
    checkAccess(w, key, true);
    prove(key);
  }
  const scout = attempt(store, w, "scout", "scout");
  rmSync(join(cwd, done), { force: true });
  if (provider === "claude") {
    const report = await taskTurn(store, w, scout.id, { ...invoke("plan", w, prompt), jsonSchema: SCOUT_OUTPUT_JSON_SCHEMA }, w.program("plan"));
    expect(parseReport(JSON.stringify(JSON.parse(report.structuredOutput!).report)).ok).toBe(true);
  } else {
    await taskTurn(store, w, scout.id, invoke("plan", w, brief), withResult(w, DEFAULTS.scout.report));
    expect(parseReport(file(join(cwd, done))).ok).toBe(true);
  }
  checkAccess(w, "scout", true);
  prove("scout");
  if (provider === "gemini") return prove("review", "not offered");
  const isolated = provider === "claude" ? null : isolatedCodexHome(join(home, ".codex"), w.root,
    { signIn: provider === "codex", sessions: null });
  try {
    const env: Record<string, string> = {};
    if (isolated) env.CODEX_HOME = isolated.dir;
    if (provider === "openrouter") env.OPENROUTER_API_KEY = readProviderKey(provider, home)!;
    const review = invoke("review", w, "You are the automatic REVIEWER");
    checkChoice(w, w.adapter.argv(review));
    const { result, parsed } = await launch(w, review, loginCheck(w) + " || exit 81\n" + w.program("review"), { env });
    expect(result.code).toBe(0);
    expect(parseBuildFindings(parsed.finalMessage ?? "")).toMatchObject({ ok: true, findings: [] });
    checkAccess(w, "review", true);
    prove("review");
  } finally { isolated?.cleanup(); }
}

// A saved exit exercises the gateway and its sign-in recovery without nesting a sandbox around the fixture.
async function collect(store: Store, w: Wire, a: ReturnType<typeof attempt>, request: Invocation, result: ExecResult) {
  const { provider, model } = w;
  const { now: at, leaseId } = a.base;
  return invokeAgent(store, a.id, { provider, model }, request, {
    clock: () => at, keyHome: w.home, adoptHost: finishedHost(w, a.id, a.taskRef, leaseId, at, result),
  });
}

async function failures(store: Store, w: Wire, prove: Proof) {
  const { provider, model } = w, request = invoke("build", w, brief);
  const missing = await w.adapter.defaultRunner("/bin/sh", [join(w.root, "absent")], w.options(acpOptions(w, request)));
  expect(missing.code).not.toBe(0);
  expect(w.adapter.parse(missing.stdout).sessionId).toBeNull();
  for (const key of ["offline", "crash", "auth"] as const) {
    const failed = attempt(store, w, key);
    const hosted = key === "auth" && w.acp ? await hostedRefusal(w, failed.id, failed.taskRef, failed.base.leaseId, {
      prompt: request.brief, model, expect: { name: "FakeCode", version: "1.0.0" }, authMethod: w.acp.authMethod ?? null,
    }) : null;
    const result = hosted ? hostExitToExecResult(hosted.exit) : (await launch(w, request, w.program(key))).result;
    const parsed = w.adapter.parse(result.stdout);
    const terminal = parsed.structuralTerminal;
    const authMode = readAuthMode(provider, w.home);
    const source = { provider, authMode, version: null };
    const outcome = classifyTerminal({ terminal, exit: result, earlyExit: result.stderr, run: source });
    const parallel = key === "auth" && w.acp ? attempt(store, w, "parallel") : null;
    if (parallel) {
      addApprover(store, "alex", now());
      // Reproduce the group probe racing the last helper's exit, without depending on OS scheduling.
      expect(parsed.acp?.exit?.how).toBe("kill");
      const draining = result.stdout.replace(/"leftover":false/, '"leftover":true');
      expect(w.adapter.parse(draining).acp?.exit?.leftover).toBe(true);
      await collect(store, w, parallel, request, { ...result, stdout: draining });
      expect(store.getRun(parallel.id)?.terminalClass).toBe("auth-expired");
    }
    if (buildsOnly(provider)) {
      if (hosted) await invokeAgent(store, failed.id, { provider, model }, request, {
        clock: now, keyHome: w.home, adoptHost: hosted,
      });
      else await collect(store, w, failed, request, result);
      expect(store.getRun(failed.id)).toMatchObject({ authMode, terminalClass: outcome });
    } else store.stampTerminalClass(failed.id, authMode, outcome);
    const ended = finalize(store, failed.base.leaseId, { kind: "failure", runId: failed.id, taskId: key,
      failureClass: "agent-error", message: "Could not start", worktree: w.cwd, now: now() });
    expect(ended.ok).toBe(true);
    expect(store.getRun(failed.id)?.outcome).toBe("failed");
    if (key !== "auth") {
      expect(result.code).not.toBe(0);
      expect(parsed.sessionId).toBeNull();
      expect(outcome).not.toBe("auth-expired");
      if (key === "offline") expect(result.stderr).toContain("ENOTFOUND");
      prove(key);
      expect(signInNotices(store)).toEqual([]);
    } else {
      if (w.acp) {
        expect(terminal).toMatchObject({ failed: true, code: "auth-required" });
        for (const text of ["Not logged in", "Please run /login", "Invalid API key", "Authentication required", "HTTP 401"]) {
          expect(classifyTerminal({ terminal: null, earlyExit: text, run: source })).toBe("unknown");
          for (const code of ["rpc:429", "rpc:-32603", "auth-setup", "protocol"]) {
            expect(classifyTerminal({ terminal: { failed: true, text, code }, earlyExit: text, run: source })).toBe("not-exhausted");
          }
        }
        for (const failure of [{ timedOut: true }, { notFound: true }, { stoppedByPlane: true },
          { transientSpawnFailure: true }, { containment: { refused: "blocked" } },
          { containment: { backend: "cgroup2" as const, id: "fixture", empty: false } }]) {
          const exit = hostExitToExecResult({ ...hosted!.exit, ...failure });
          expect(classifyTerminal({ terminal, exit, run: source })).toBe("not-exhausted");
        }
      }
      expect(outcome).toBe("auth-expired");
      expect(ended).toMatchObject({ disposition: "auth-expired", provider });
      expect(store.lookupRef(key)?.strikes).toBe(0);
      expect(store.getTask(key)?.state).toBe("queued");
      expect(store.hasLiveClaim(failed.taskRef, now())).toBe(false);
      expect(store.activeHold(failed.taskRef, now())).toBeNull();
      if (parallel) {
        expect(finalize(store, parallel.base.leaseId, { kind: "failure", runId: parallel.id, taskId: "parallel",
          failureClass: "agent-error", message: "Could not start", worktree: w.cwd, now: now() }))
          .toMatchObject({ disposition: "auth-expired", provider });
        expect(signInGate(store, [provider], now()).waiting).toMatchObject({ runs: 2 });
        expect(store.handle.prepare("SELECT id FROM notification WHERE kind = 'auth-expired'").all()).toHaveLength(1);
      }
      const notice = { provider, title: expect.stringContaining(providerName(provider)),
        command: w.acp?.signIn ?? (provider === "claude" ? "" : expect.stringMatching(/\S/)) };
      expect(signInNotices(store)).toMatchObject([notice]);
      expect(signInGate(store, [provider === "claude" ? "codex" : "claude"], now()).waiting).toBeNull();
      expect(signInGate(store, [provider], now(), failed.taskRef).waiting).toMatchObject({ provider });
      expect(authWaitOf(store, failed.taskRef)).toMatchObject({ provider, authMode });
      const later = new Date(now().getTime() + AUTH_TRIAL_MS);
      expect(signInGate(store, [provider], later, failed.taskRef).waiting).toBeNull();
      expect(signInGate(store, [provider], later).waiting).toMatchObject({ provider });
      const recovered = attempt(store, w, key, "builder", later);
      expect(recovered.taskRef).toBe(failed.taskRef);
      if (buildsOnly(provider)) {
        const next = await launch(w, request, w.program("build"));
        const ok = await collect(store, w, recovered, request, next.result);
        expect(ok.kind === "ran" && ok.outcome.sessionId).toBeTruthy();
      } else {
        const ok = await taskTurn(store, w, recovered.id, request, w.program("build"), undefined, () => later);
        expect(ok.sessionId).toBeTruthy();
      }
      expect(signInNotices(store)).toEqual([]);
      prove(key);
    }
  }
  const reset = new Date(now().getTime() + 60000), resetsAt = reset.getTime() / 1000;
  const read = async (frame: unknown) => JSON.parse((await w.buffered(output(frame))).stdout) as unknown;
  const reading = provider === "claude" ? claudeLimitsOf(await read({ type: "rate_limit_event",
    rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt } }))
    : provider === "codex" ? codexLimitsOf(await read({ rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt } } }))
    : provider === "antigravity" ? geminiLimitsOf(await read({ status: "SUCCESS", num_turns: 0, command: { name: "usage",
      data: { groups: [{ buckets: [{ id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: reset.toISOString() }] }] } } }))
    : undefined;
  if (reading === undefined) return prove("limit", "not offered");
  if (!reading) throw Error("No plan window");
  store.recordProviderLimits(reading, now());
  const spec = { provider, model: w.acp ? "gemini-4-neon" : model };
  expect(outOfQuota(store, spec, now())?.resetAt).toBe(reset.toISOString());
  expect(outOfQuota(store, spec, reset)).toBeNull();
  expect((await launch(w, request, w.program("build"))).parsed.sessionId).toBeTruthy();
  prove("limit");
}

async function question(store: Store, w: Wire, prove: Proof) {
  const { cwd: worktree } = w;
  const decision = { urgency: "blocking", recap: "Choose the scope.", question: "Keep examples?",
    options: [{ id: "keep", label: "Keep", consequence: "Preserves examples.", reversible: true },
      { id: "omit", label: "Omit", consequence: "Shortens the notes.", reversible: true }], recommendation: "keep" };
  const a = attempt(store, w, "ask");
  const investigation = { ...invoke("build", w, brief), readOnly: true };
  await taskTurn(store, w, a.id, investigation, withResult(w, { version: 2, status: "needs-decision", decision }));
  const mailbox = "question.json";
  splitResultFile({ worktree, done, mailbox, proof: "proof.json", proposal: null, observes: false, evidence: null });
  const asked = parseDecision(file(join(worktree, mailbox)));
  if (!asked.ok) throw Error("Bad question");
  const parked = finalize(store, a.base.leaseId, { kind: "park", taskId: "ask", runId: a.id, decision: asked.decision,
    artifactIds: [], now: now() });
  if (!parked.ok) throw Error(parked.reason);
  const answered = store.answerDecision({ id: parked.decisionId, choice: "keep", by: "alex", via: "cli", note: answer }, now());
  if (!answered.ok) throw Error(answered.reason);
  const b = attempt(store, w, "ask", "builder", now());
  const attached = store.attachAnswers(b.id, b.taskRef);
  expect(attached.map(one => one.id)).toEqual([parked.decisionId]);
  // A filed scope would invalidate this legacy attempt's route. Use a separate copy of the same goal for the brief.
  store.createTask({ id: "scope", title: prompt }, now());
  const next = buildBrief(propose(store, { taskId: "scope", goal: prompt, now: now() }), "ask", done,
    attached.map(one => ({ decision: one, choice: one.choice!, note: one.note })));
  const request = { ...investigation, brief: next };
  await taskTurn(store, w, b.id, request, w.program("build"));
  expect(w.acp ? file(w.log).includes(answer) : w.adapter.argv(request).some(arg => arg.includes(answer)) ||
    w.adapter.stdin?.(request)?.includes(answer)).toBe(true);
  expect(parseHandoff(file(join(worktree, done))).ok).toBe(true);
  checkAccess(w, "investigate", true);
  prove("investigate");
  prove("question");
}

async function lead(w: Wire, prove: Proof) {
  const ids = (Object.keys(leads) as (keyof typeof leads)[]).filter(id => leads[id] === w.provider);
  const input = { system: "Summarize the task.", dataDocument: "{}", history: [{ role: "operator" as const, text: prompt }],
    tools: [{ name: "recap", description: "Summarize the task", inputSchema: { type: "object", properties: {}, additionalProperties: false } }] };
  for (const provider of ids) {
    if (provider === "anthropic-api" || provider === "openrouter-api") {
      const request = composeLeadRequest({ ...input, provider, model: w.model, key: "fixture-only" });
      expect(JSON.parse(request.body).tools).toHaveLength(1);
      const reply = provider === "anthropic-api"
        ? { type: "message", content: [{ type: "tool_use", id: "call_1", name: "recap", input: {} }],
          stop_reason: "tool_use", usage: { input_tokens: 10, output_tokens: 2 } }
        : { choices: [{ finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [
          { type: "function", id: "call_1", function: { name: "recap", arguments: "{}" } }] } }],
          usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.001 } };
      const response = await performLeadRequest(request, provider, new AbortController().signal,
        async () => new Response((await w.buffered(output(reply))).stdout, { headers: { "content-type": "application/json" } }));
      expect(response).toMatchObject({ ok: true, answer: { calls: [{ name: "recap", args: {} }] } });
    } else {
      // It reads the whole question first, as a real one does: one that ended early would break the pipe.
      const generic = "/bin/cat > /dev/null\n" + output({ response: JSON.stringify({ text: "", calls: [{ id: "c1", name: "recap", argumentsJson: "{}" }] }) });
      const response = await performSubscriptionLeadRequest({ ...input, provider, model: "default", timeoutMs: 5000 },
        (name, args, opts) => {
          const system = args.indexOf("--system-prompt-file");
          const offered = system < 0 ? "" : file(args[system + 1]!);
          expect([offered, opts?.stdin ?? "", ...args].some(part => part.includes('"name":"recap"'))).toBe(true);
          const body = name === "claude" || name === "codex" ? "exec " + quote(join(w.bin, name)) + ' "$@"' : generic;
          return w.buffered(body, args, { cwd: opts?.cwd ?? w.cwd, stdin: opts?.stdin ?? "" });
        }, bin => (bin === "agy" ? "/opt/agy" : null));
      expect(response).toMatchObject({ ok: true, answer: { calls: [{ name: "recap", args: {} }] } });
    }
  }
  prove("lead", ids.length ? "works" : "not offered");
}

async function chat(store: Store, w: Wire, prove: Proof) {
  const { provider, cwd } = w, modelId = provider === "gemini" ? "gemini-4-neon" : w.model;
  if (!w.acp) {
    const server = { command: "/bin/false", args: [] };
    const config = join(w.root, "tools.json");
    if (provider === "pi") {
      // Only parse the saved settings. No listener is started or contacted.
      writeFileSync(config, JSON.stringify({ version: 1, servers: [{ name: "notes", url: "http://127.0.0.1:1/notes", token: "fixture-only" }] }));
      w.env[PI_TOOLS_ENV] = config;
      expect(readPiToolsFile(file(config)).map(one => one.name)).toEqual(["notes"]);
    } else writeFileSync(config, JSON.stringify({ mcpServers: { notes: server } }));
  }
  const replay = directChatHistoryOf(provider) === "replay";
  const queue = new ChatQueue(join(w.root, "queue.json"), { ownerOf: () => "alex", recent: () => [thread], now, went: () => false });
  const skillsPrompt = "Always check examples.";
  let sessionId: string | null = null, previous = "";
  for (const stage of ["chat", "stop", "resume"] as const) {
    const stopping = stage === "stop", first = stage === "chat";
    const userPrompt = stage === "resume" ? queue.messages(thread)!.prompt : stopping ? "Wait here" : prompt;
    const text = buildTurnPrompt({ branch: "task", userPrompt, isFirstTurnForProvider: first || replay,
      priorTurns: first || !replay ? [] : [{ userPrompt: prompt, assistantText: previous }], skillsPrompt });
    let queued = false;
    function interrupt() {
      queued = queue.add(thread, "alex", { requestId: turn, queuedAt: stamp, prompt: answer, by: "person" },
        { afterStopTurnId: null }).ok;
    }
    let lines: string[] = [];
    if (w.acp) {
      const steps = new Map<string, { name: string; detail: string }>(), acp = acpOptions(w, invoke("build", w, text)).acp!;
      let stop: () => void;
      acp.onControl = control => { stop = () => control.stop(500); };
      const body = stopping ? w.program("chat").replace("FAKE_ACP=ok", "FAKE_ACP=slow-fake") : w.program("chat");
      const { parsed, result } = await launch(w, invoke("build", w, text), body, { acp, onStreamEvent(event) {
        const update = event["acp"];
        if (!update || typeof update !== "object") return;
        for (const line of acpTurnLines(update as Record<string, unknown>, steps)) lines.push(JSON.stringify({ acpTurn: 1, ...line }));
        if (stopping && !queued && lines.length) { try { interrupt(); } finally { stop(); } }
      } });
      expect(file(w.log).includes("prompt:" + text)).toBe(true);
      if (stopping) expect(file(w.log)).toContain("session/cancel");
      else {
        expect(result.code === 0 && parsed.promptConsumed).toBe(true);
        lines.push(JSON.stringify({ acpTurn: 1, kind: "done" }));
      }
      if (stage === "resume") expect(text).toContain(previous);
    } else {
      const args = buildProviderCommand({ provider, modelId, prompt: text, sessionId, toolArgv: toolArgs(w) });
      if (first && provider !== "gemini") expect(toolArgs(w).every(arg => args.includes(arg))).toBe(true);
      expect(args.includes(text)).toBe(true);
      if (!first) expect(sessionId !== null && args.includes(sessionId)).toBe(true);
      const controller = new AbortController();
      const wait = "exec " + quote(process.execPath) + " -e " + quote('require("fs").watch(".",()=>{})');
      const body = stopping ? w.program("start") + "\n" + wait : w.program("chat");
      const result = await w.buffered(body, args, { signal: controller.signal, onStdout() {
        if (stopping && !queued) { try { interrupt(); } finally { controller.abort(); } }
      } });
      if (stopping) expect(result.code).not.toBe(0);
      else { expect(result.code).toBe(0); lines = result.stdout.split("\n"); }
    }
    if (stopping) {
      expect(queued).toBe(true);
      queue.hold(thread, STOPPED_QUEUE);
      queue.stopped(thread);
      expect(queue.messages(thread)).toMatchObject({ prompt: answer, held: STOPPED_QUEUE });
      prove("stop"); prove("queue");
      continue;
    }
    const events = lines.flatMap(line => parseDirectChatLine(line, provider));
    expect(events.some(event => event.kind === "completed")).toBe(true);
    const timeline = createTimelineBuilder();
    for (const event of events) {
      if (event.kind === "session_id") sessionId = event.sessionId;
      feedTimelineEvent(timeline, event);
    }
    previous = finalizeTimelineForClient(timeline.items).map(item => item.kind === "text" ? item.text : "").join("");
    expect(previous.length).toBeGreaterThan(0);
    if (first) { expect(text).toContain(skillsPrompt); prove("skills"); }
    else expect(text).toContain(answer);
    prove(stage);
  }
  if (!hasSecretCards(provider)) return prove("secret", "not offered");
  store.upsertProject(cwd, "repo", now());
  addApprover(store, "alex", now());
  store.handle.prepare(`INSERT INTO direct_chat_thread
    (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at, git_dir)
    VALUES (?, 'alex', 1, 'test thread', ?, '/tmp/clone', 'dc/1', ?, ?, ?, ?, ?, '/tmp/git')`)
    .run(thread, cwd, "a".repeat(40), provider, modelId, stamp, stamp);
  store.handle.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, created_at)
    VALUES (?, ?, 1, '/secret', '/tmp/log', '/tmp/err', 'completed', ?)`).run(turn, thread, stamp);
  const host = new DirectChatHost(store, { stateRoot: w.root, now });
  const row = host.getThreadRecord("alex", thread)!;
  expect(askedSecret("/secret")).toMatchObject({ name: null });
  openSecretCard(store, row, turn, null, false, now());
  expect(secretView(store, row, turn, now()).secretCard?.askName).toBe(true);
  expect(host.getThreadRecord("someone", thread)).toBeNull();
  prove("secret");
}

// The real broker listens on a port. Exercise selection and the delivery formats from tool-parity.test.ts offline.
function toolArgs(w: Wire) {
  if (isAcpProvider(w.provider)) return [];
  switch (w.provider) {
    case "claude": return ["--mcp-config", join(w.root, "tools.json")];
    case "codex": case "openrouter": return ["-c", 'mcp_servers.notes.command="/bin/false"'];
    case "gemini": return ["--allowed-mcp-server-names", "notes"];
    case "pi": return ["--extension", join(import.meta.dirname, "pi-tools-extension.ts")];
  }
}

async function tools(store: Store, w: Wire, prove: Proof) {
  const { provider, cwd, home } = w;
  const a = attempt(store, w, "tools");
  store.upsertProject(cwd, "repo", now());
  const spec = validateToolSpec({ name: "notes", command: "/bin/false", args: [] });
  expect(addToolTo(store, cwd, spec, "fixture", "alex", now(), { home }).ok).toBe(true);
  const launchTools = toolLaunchFor(store, a.id, home);
  expect(launchTools.tools.map(t => t.spec.name)).toEqual(["notes"]);
  if (w.acp) {
    expect(JSON.parse(file(join(cwd, "mcp.servers.json")))).toMatchObject([{ name: spec.name, command: spec.command }]);
  } else {
    const toolArgv = toolArgs(w);
    const request = { ...invoke("build", w, brief), toolArgv };
    const verify = toolArgv.map(arg => 'case " $* " in *' + quote(" " + arg + " ") + '*) ;; *) exit 82 ;; esac').join("\n");
    const settings = provider === "pi" ? 'test -s "$TOOLROLL_PI_TOOLS"' : provider === "gemini"
      ? 'test -s "$GEMINI_CLI_SYSTEM_SETTINGS_PATH"' : provider === "claude" ? "test -s " + quote(toolArgv[1]!) : ":";
    const env: Record<string, string> = provider === "gemini" ? { GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(w.root, "tools.json") } : {};
    const { parsed, result } = await launch(w, request, [verify, settings, w.program("build")].join("\n"), { env });
    expect(result.code).toBe(0);
    expect(parsed.sessionId).toBeTruthy();
  }
  prove("tools");
  if (provider === "gemini") await existingGeminiChat(w);
  else expect(chatToolRoute(provider)).toEqual({ via: provider });
  prove("chatTools");
}

const lowModel = "gemini-4-neon-low";
const baseModel = "gemini-4-neon";
const geminiOwner = "alex";

async function beforeCheck(w: Wire, g: ReturnType<typeof geminiWorld>, implicit = false) {
  const { store, host, repo } = g;
  store.saveApprover(geminiOwner, "h".repeat(64), now());
  const spec = validateToolSpec({ name: "notes", command: "/bin/false", args: [] });
  expect(addToolTo(store, repo, spec, "fixture", geminiOwner, now(), { home: w.home }).ok).toBe(true);
  const first = implicit ? await g.start() : await g.start(baseModel, "low");
  if (!first.ok) throw Error(first.error);
  mkdirSync(dirname(first.turn.logPath), { recursive: true });
  writeFileSync(first.turn.logPath, (await w.buffered(w.program("chat"))).stdout);
  g.finish();
  const initial = host.getThreadRecord(geminiOwner, first.thread.id)!;
  expect(initial).toMatchObject({ provider: "gemini", modelId: implicit ? baseModel + "-high" : baseModel, effort: implicit ? null : "low", providerSessionId: "conv_abc_1" });
  return initial;
}

test.each(["provider", "model", "tool", "effort", "launch", "late policy"])("existing Gemini conversation survives a blocked move (%s)", async reason => {
  const w = wire("gemini"), dirs: string[] = [];
  const g = geminiWorld(dirs, now());
  const { store, stateRoot, acpFence } = g;
  const agy = script(join(w.bin, "chat-fixture"), [
    'case " $* " in *" --conversation conv_abc_1 "*) ;; *) exit 71 ;; esac',
    reason === "model" ? ':' : 'case " $* " in *" --effort low "*) ;; *) exit 72 ;; esac',
    w.program("chat"),
  ].join("\n"));
  let ended = () => {};
  const turnEnded = new Promise<void>(resolve => { ended = resolve; });
  const host: DirectChatHost = new DirectChatHost(store, {
    stateRoot, acpFence, now, testOnlyInProcessLaunch: true, locateBinary: () => agy,
    onNotify: note => {
      const status = host.getThread(geminiOwner, note.threadId)?.turns.find(one => one.id === note.turnId)?.status;
      if (status !== undefined && status !== "running") ended();
    },
    // Invalid OS launch, after the turn has its spec and charge. No spawn stub.
    acpTurnCommand: () => ({ file: "invalid\0launch", args: [] }),
  });
  try {
    const initial = await beforeCheck(w, g, reason === "model");
    const { id } = initial;
    g.checkGemini(reason === "effort" || reason === "model" ? [baseModel] : [baseModel, lowModel]);
    const blocked = { ...OPEN_POLICY, providers: ["gemini" as const] };
    const request = { owner: geminiOwner, threadId: id, requestId: turn, prompt: "Continue from those notes." };
    if (reason === "late policy") {
      const started = await g.host.sendMessage(request);
      if (!started.ok) throw Error(started.error);
      store.setOrgPolicy(blocked, "alex", now());
      const path = join(dirname(started.turn.logPath), started.turn.id + ".acp.json");
      const lines: unknown[] = [];
      expect(await runAcpTurn(path, line => lines.push(line))).toBe(1);
      expect(lines).toContainEqual(expect.objectContaining({ kind: "failed", message: expect.stringContaining("policy") }));
      g.finish();
    } else {
      if (reason === "provider") store.setOrgPolicy(blocked, "alex", now());
      if (reason === "model") store.setOrgPolicy({ ...OPEN_POLICY, models: [initial.modelId] }, "alex", now());
      if (reason === "tool") store.setOrgPolicy({ ...OPEN_POLICY, tools: ["other"] }, "alex", now());
      const sent = await host.sendMessage(request);
      if (reason === "launch") expect(sent).toMatchObject({ ok: false, status: 500 });
      else {
        if (!sent.ok) throw Error("The original conversation did not continue");
        // The turn is a real process: a busy computer can take seconds to start it.
        host.startPolling();
        await turnEnded;
        expect(host.getThread("alex", id)?.turns.at(-1)?.status).toBe("completed");
        expect(g.fenced).toHaveLength(0);
      }
    }
    expect(host.getThreadRecord("alex", id)).toMatchObject({
      provider: initial.provider, modelId: initial.modelId, effort: initial.effort, providerSessionId: initial.providerSessionId,
    });
    expect(host.getThread("alex", id)?.turns.at(-1)?.switchedFromProvider).toBeNull();
  } finally {
    host.close();
    g.host.close();
    store.close();
    cleanTempDirs(dirs);
    rmSync(w.root, { recursive: true, force: true });
  }
});

async function existingGeminiChat(w: Wire) {
  const dirs: string[] = [];
  const g = geminiWorld(dirs, now());
  try {
    const { store, host, repo } = g;
    const initial = await beforeCheck(w, g);
    const { id, clonePath, branch } = initial;
    const previous = host.getThread("alex", id)!.turns[0]!;
    expect(previous.assistantText.length).toBeGreaterThan(0);
    g.checkGemini([baseModel, lowModel]);
    expect(geminiToolModel(store, repo, "gemini-3.8-flash")).toBeNull();
    const request = { owner: "alex", threadId: id, requestId: turn, prompt: "Save that in my notes." };
    expect((await host.sendMessage({ ...request, owner: "someone" })).ok).toBe(false);
    expect((await host.sendMessage({ ...request, stillAllowed: () => false })).ok).toBe(false);
    expect(host.getThreadRecord("alex", id)).toEqual(initial);
    store.setSpendDefaults({ buildPerRunMicrousd: 1_000_000 }, "alex", now());
    expect(await host.sendMessage(request)).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("cap") });
    expect(g.specs).toHaveLength(0);
    expect(host.getThreadRecord("alex", id)).toEqual(initial);
    store.setSpendDefaults({ buildPerRunMicrousd: null }, "alex", now());
    const reply = await host.sendMessage(request);
    if (!reply.ok) throw Error(reply.error);
    expect(g.specs).toHaveLength(1);
    const next = g.specs[0]!;
    expect(next.provider).toBe("antigravity");
    expect(next.model).toBe(lowModel);
    expect(next.tools).toEqual({ turnId: reply.turn.id, threadId: id, repo, person: "alex" });
    expect(chatToolRoute(next.provider)).toEqual({ via: "antigravity" });
    for (const text of [previous.userPrompt, previous.assistantText.slice(0, 80), request.prompt]) expect(next.prompt).toContain(text);
    expect(host.getThreadRecord("alex", id)).toMatchObject({ provider: "gemini", providerSessionId: initial.providerSessionId });
    const ran = await runAcpSession(next.launch.file, [...next.launch.prefix, ...next.argv], w.options({
      cwd: next.cwd, processGroup: true, env: { FAKE_ACP: "gemini", FAKE_ACP_GOOGLE: "1" },
      acp: { startGate: true, prompt: next.prompt, expect: next.expect, model: next.model, authMethod: next.authMethod },
      onSpawn: pid => recordAcpAgentSpawn(next, { pid, pgid: pid, startIdentity: "fixture-" + pid }),
    }));
    expect(ran.code).toBe(0);
    expect(acpParse(ran.stdout).promptConsumed).toBe(true);
    expect(host.getThreadRecord("alex", id)).toMatchObject({ provider: next.provider, modelId: next.model,
      providerSessionId: null, effort: null, clonePath, branch });
    expect(host.getThread("alex", id)!.turns.map(t => t.id)).toEqual([previous.id, reply.turn.id]);
    expect(host.getThread("alex", id)!.turns.at(-1)?.switchedFromProvider).toBe("gemini");
    expect(await host.sendMessage(request)).toMatchObject({ ok: true, created: false, turn: { id: reply.turn.id } });
    expect(g.threads()).toEqual({ n: 1 });
    g.finish();
    store.revokeAcpAttestation("antigravity", "laptop", "alex", now());
    expect((await g.send(id)).ok).toBe(false);
    expect(g.specs).toHaveLength(1);
  } finally {
    g.host.close();
    g.store.close();
    cleanTempDirs(dirs);
  }
}
