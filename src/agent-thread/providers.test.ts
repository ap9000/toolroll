/** Agent provider builders, turn lifecycle, level lowering, and sanitized environments (`providers.ts`). */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSanitizedChildEnv, codingEnvironment, createCodexCodingProvider, flexibleAgentLaunch,
  defaultModelForProvider, listDirectChatSubscriptionModels, lowerFlexibleThreadLevel, recoverFlexibleLaunchesOf, startFlexibleTurn,
} from "./providers.js";
import { FLEXIBLE_START_GATE, stopFlexibleThreadAgent } from "./fence.js";
import { flexibleThread, prepareFlexibleThread, removeFlexibleThread, type FlexibleThreadPaths } from "./git-workspace.js";
import {
  flexibleLaunch, freshProviderFolder, holdLaunch, onLaunchStopped, realCustodyIO,
  revokeLaunch, startIdentityOf, unsettledLaunch, watchLaunch,
} from "./custody.js";
import { FLEXIBLE_PROVEN, admitFlexibleTurn, beginFlexibleTurn, flexibleTurn, setFlexibleSetting, threadLevelAllowed } from "./guards.js";
import { startFlexibleRelay } from "./relay.js";
import { recordCatalog } from "../model-catalog.js";
import { deleteProject, projectRunning } from "../project-delete.js";
import { seedFlexibleTerms, threadWorld, until, type ThreadWorld } from "../../test/flexible-thread-world.js";
import { fakePid } from "../../test/fake-pid.js";

vi.mock("./guards.js", async orig => ({ ...await orig<typeof import("./guards.js")>(), flexibleAvailable: () => true }));

const NOW = new Date("2026-11-14T12:00:00.000Z"), STORAGE = { names: [], denies: [] }, io = realCustodyIO(() => null);
let world: ThreadWorld, digest: string, keys = 0;
const children: ChildProcess[] = [], spawnedHere = new Map<number, ChildProcess>();

beforeEach(() => { world = threadWorld(); world.store.saveApprover("alex", "hash-a", NOW); setFlexibleSetting(world.store, true, "alex", NOW); ({ digest } = seedFlexibleTerms(world.store, world.project, "alex", NOW)); });
afterEach(() => { for (const c of children.splice(0)) { try { process.kill(-c.pid!, "SIGKILL"); } catch {} } spawnedHere.clear(); world.store.close(); rmSync(world.dir, { recursive: true, force: true }); });

const gen = () => world.store.accountOf("alex")!.generation;
async function thread() {
  const made = await prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW });
  if (!made.ok) throw new Error(made.message); return { id: made.thread.id, paths: made.paths };
}
function admit(id: string, over: Partial<Parameters<typeof admitFlexibleTurn>[1]> = {}) {
  const m = admitFlexibleTurn(world.store, { thread: id, starter: { name: "alex", generation: gen() }, digest, level: "full", freshProof: false, provider: "claude",
    model: "claude-sonnet-4-5", billing: "subscription", requestKey: `m-${++keys}`, holder: "h1", clock: () => NOW, ...over });
  if (!m.ok) throw new Error(`${m.reason}: ${m.message}`); return m.turn;
}
const launches = () => world.store.handle.prepare("SELECT id, state FROM flexible_thread_launch ORDER BY started_at").all().map(r => ({ ...r }));
const startInput = (turn: string, over: Partial<Parameters<typeof startFlexibleTurn>[1]> = {}) => ({
  turn, holder: "h1", clock: () => NOW, network: { proxyPort: 41_000, token: "run-token", proxyEnv: {}, close: () => {} },
  relay: { url: "http://127.0.0.1:1", port: 1, issue: () => ({ url: "http://127.0.0.1:1", token: "relay-token", revoke: () => {} }) }, storage: STORAGE, ...over });
function agent(paths: FlexibleThreadPaths, script = "sleep 30") {
  const c = spawn("/bin/sh", ["-c", script], { cwd: paths.repo, detached: true, stdio: "ignore" }); children.push(c); spawnedHere.set(c.pid!, c);
  return { pid: c.pid!, start: startIdentityOf(c.pid!, io)!, closed: new Promise<void>(d => c.once("close", () => d())) };
}
function live(id: string, pid: number, start: string, over: { level?: string; state?: string; holder?: string; fence?: string | undefined; held?: boolean } = {}) {
  const launch = `${pid.toString(16).padStart(8, "0")}${randomBytes(12).toString("hex")}`;
  world.store.handle.prepare(`INSERT INTO flexible_thread_launch (id, thread, provider, level, fence_digest, holder, host, marker, leader_pid, leader_start, state, started_at) VALUES (?, ?, 'claude', ?, ?, ?, 'here', ?, ?, ?, ?, ?)`).run(launch, id, over.level ?? "full", over.fence ?? "f".repeat(32), over.holder ?? "h1", "9".repeat(32), pid, start, over.state ?? "live", NOW.toISOString());
  world.store.handle.prepare("UPDATE flexible_thread SET live_pid = ?, live_since = ? WHERE id = ?").run(pid, NOW.toISOString(), id);
  const c = spawnedHere.get(pid); if (c !== undefined && over.held !== false) holdLaunch(launch, c); return launch;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("environment separation, coding provider, and agent launch builders", () => {
  test("Direct Chat defaults, exact Claude IDs and supported efforts from the Codex cache", () => {
    const current = ["claude-opus-5-6", "claude-sonnet-5-6"];
    const previous = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"];
    recordCatalog(world.store, [...current, ...previous].map(id => ({
      source: "claude", id, name: id, context: null, inputUsd: null, outputUsd: null, tools: true, releasedAt: null,
    })), NOW);
    // Offered before any catalog check: an organisation without data retention can't run Opus 5.6.
    expect(listDirectChatSubscriptionModels(undefined, world.dir).map(m => m.id)).toEqual(expect.arrayContaining(["claude-opus-5-5", "claude-sonnet-5-5"]));
    const fallback = listDirectChatSubscriptionModels(world.store, world.dir);
    const ids = fallback.filter(m => m.provider === "claude").map(m => m.id);
    expect(ids.slice(0, 6)).toEqual([...current, "opus", "sonnet", "haiku", "fable"]);
    expect(ids.slice(6).sort()).toEqual(previous.sort());
    expect(defaultModelForProvider("claude")).toBe(current[0]);
    const slug = "gpt-6.3-astra";
    const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"];
    expect(defaultModelForProvider("codex")).toBe(slug);
    expect(fallback.find(m => m.provider === "codex")).toMatchObject({ id: slug, efforts, contextWindow: 272_000 });
    mkdirSync(join(world.dir, ".codex"));
    writeFileSync(join(world.dir, ".codex", "models_cache.json"), JSON.stringify({ models: [{
      slug, visibility: "list", context_window: 272_000, default_reasoning_level: "medium",
      supported_reasoning_levels: [...efforts, "persistent"].map(effort => ({ effort })),
    }] }));
    expect(listDirectChatSubscriptionModels(world.store, world.dir).filter(m => m.provider === "codex"))
      .toEqual([expect.objectContaining({ id: slug, efforts, defaultEffort: "medium", contextWindow: 272_000 })]);
  });

  test("env sanitization, createCodexCodingProvider, flexibleAgentLaunch & threadLevelAllowed", () => {
    const child = buildSanitizedChildEnv("claude", { PATH: "/usr/bin", HOME: "/h", CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x", OPENAI_API_KEY: "secret", CUSTOM_ENV: "extra" });
    expect(child).toMatchObject({ HOME: "/h", CLAUDE_CONFIG_DIR: "/c", GIT_TERMINAL_PROMPT: "0" });
    expect(child["CODEX_HOME"] ?? child["OPENAI_API_KEY"] ?? child["CUSTOM_ENV"]).toBeUndefined();
    const oldS = process.env["TOOLROLL_SESSION_SECRET"], oldC = process.env["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"];
    process.env["TOOLROLL_SESSION_SECRET"] = "secret-value"; process.env["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"] = "codex-val";
    try { const env = codingEnvironment(); expect(env["TOOLROLL_SESSION_SECRET"]).toBeUndefined(); expect(env["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"]).toBeUndefined(); expect(env["HOME"]).toBe(process.env["HOME"]); }
    finally {
      if (oldS === undefined) delete process.env["TOOLROLL_SESSION_SECRET"]; else process.env["TOOLROLL_SESSION_SECRET"] = oldS;
      if (oldC === undefined) delete process.env["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"]; else process.env["CODEX_INTERNAL_ORIGINATOR_OVERRIDE"] = oldC;
    }
    const provider = createCodexCodingProvider({ cwd: world.project }); expect(typeof provider.request).toBe("function"); expect(typeof provider.close).toBe("function");

    const relay = { url: "http://127.0.0.1:9", token: "tr-relay-x" };
    const made = flexibleAgentLaunch("claude", "full", { model: "claude-sonnet-4-5", relay, configHome: "/state/threads/t/cache/provider-home" });
    if (!made.ok) throw new Error(made.message);
    expect(made.spec.file).toBe("claude");
    expect(made.spec.args).toEqual(expect.arrayContaining(["--permission-mode", "bypassPermissions", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}', "--model", "claude-sonnet-4-5"]));
    expect(made.spec.args).not.toContain("--dangerously-skip-permissions");
    expect(made.spec.env).toEqual({ ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: relay.token, CLAUDE_CONFIG_DIR: "/state/threads/t/cache/provider-home", DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" });
    for (const p of ["codex", "openrouter"] as const) expect(flexibleAgentLaunch(p, "full", { model: "gpt-5", relay, configHome: "/h" })).toMatchObject({ ok: false, reason: "codex-unsupported" });
    for (const lvl of ["supervised", "auto"] as const) expect(flexibleAgentLaunch("claude", lvl, { model: "claude-sonnet-4-5", relay, configHome: "/h" })).toMatchObject({ ok: false, reason: "invalid-request" });
    expect(flexibleAgentLaunch("claude", "full", { model: "--dangerously-skip-permissions x", relay, configHome: "/h" })).toMatchObject({ ok: false, reason: "invalid-request" });
    expect(flexibleAgentLaunch("gemini", "full", { model: "gemini-3-pro", relay, configHome: "/h" })).toMatchObject({ ok: true, spec: { args: expect.arrayContaining(["--approval-mode", "yolo"]), env: { GEMINI_API_KEY: relay.token } } });

    expect(threadLevelAllowed({ ceiling: "escalated" }, "claude", "full")).toMatchObject({ ok: true });
    expect(threadLevelAllowed({ ceiling: "standard" }, "claude", "full")).toMatchObject({ ok: false, reason: "above-ceiling" });
    expect(threadLevelAllowed({ ceiling: "nonsense" as never }, "claude", "full")).toMatchObject({ ok: false, reason: "above-ceiling" });
    const asks = { ...FLEXIBLE_PROVEN, claude: { ...FLEXIBLE_PROVEN.claude, supervised: { offered: true as const, how: "x", asksBeforeEveryAction: true as const } } };
    expect(threadLevelAllowed({ ceiling: "safe" }, "claude", "supervised", asks)).toMatchObject({ ok: true });
  });
});

describe("turn starts, cache checks, start gate, lowering, network custody, cross-process stop & project delete", () => {
  test("refused starts, agent replacement/symlinked cache, freshProviderFolder & start gate", async () => {
    const { id, paths } = await thread(), expired = admit(id);
    expect(await startFlexibleTurn(world.store, startInput(expired, { clock: () => new Date("2026-11-15T00:00:01.000Z") }))).toMatchObject({ ok: false, reason: "turn-expired" });
    const planned = admit(id);
    world.store.recordProviderLimits({ provider: "claude", plan: null, windows: [{ window: "five_hour", usedPercent: 100, windowMinutes: 300, resetsAt: "2026-11-14T15:00:00.000Z", reached: true }] }, NOW);
    expect(await startFlexibleTurn(world.store, startInput(planned))).toMatchObject({ ok: false, reason: "cap-reached", cap: "plan" });
    world.store.handle.prepare("DELETE FROM provider_limit").run();
    const waiting = admit(id), row = world.store.handle.prepare("SELECT terms_json, digest FROM flexible_terms WHERE ended_at IS NULL").get()!;
    world.store.handle.prepare("UPDATE flexible_terms SET ended_at = ?, ended_by = 'alex', end_reason = 'off' WHERE ended_at IS NULL").run(NOW.toISOString());
    world.store.handle.prepare(`INSERT INTO flexible_terms (repo, terms_json, digest, signed_terms_json, signed_digest, signed_by, signed_at, proof, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, 'alex', ?, 'password-now', 'alex', ?)`).run(world.project, row["terms_json"], row["digest"], row["terms_json"], row["digest"], NOW.toISOString(), NOW.toISOString());
    expect(await startFlexibleTurn(world.store, startInput(waiting))).toMatchObject({ ok: false, reason: "terms-changed" });
    let closed = 0; const unoffered = admit(id), noClaude = { ...FLEXIBLE_PROVEN, claude: { ...FLEXIBLE_PROVEN.claude, full: { offered: false as const, why: "test" } } };
    expect(await startFlexibleTurn(world.store, startInput(unoffered, { proven: noClaude, network: { proxyPort: 41_000, token: "t", proxyEnv: {}, close: () => { closed++; } } }))).toMatchObject({ ok: false, reason: "level-unavailable" });
    expect(closed).toBe(1);
    for (const turn of [expired, planned, waiting, unoffered]) expect(flexibleTurn(world.store, turn)!.status).toBe("withdrawn");
    expect(launches()).toEqual([]); expect(flexibleThread(world.store, id)!.livePid).toBeNull();

    const bin = join(world.dir, "bin"); mkdirSync(bin); writeFileSync(join(bin, "claude"), "#!/bin/sh\nsleep 30\n"); chmodSync(join(bin, "claude"), 0o755);
    const oldPath = process.env["PATH"]; process.env["PATH"] = `${bin}:${oldPath ?? "/usr/bin:/bin"}`;
    try {
      for (const stale of [{ fence: "f".repeat(32) }, { holder: "h2" }, { start: "t1" }]) {
        const old = agent(paths), launch = live(id, old.pid, stale.start ?? old.start, { holder: stale.holder ?? "h1", fence: stale.fence });
        const turn = admit(id), started = await startFlexibleTurn(world.store, startInput(turn));
        if (stale.start === undefined) { await old.closed; expect(flexibleLaunch(world.store, launch)).toMatchObject({ state: "exited", stopReason: "its agent was replaced" }); }
        else { expect(started).toMatchObject({ ok: false, reason: "level-pending" }); expect(alive(old.pid)).toBe(true); process.kill(-old.pid, "SIGKILL"); await old.closed; }
        if (started.ok && started.launched === "started") { started.child.stdin!.end(); await stopFlexibleThreadAgent(world.store, { id, reason: "test", io }); }
        world.store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ? WHERE state <> 'exited'").run(NOW.toISOString());
        world.store.handle.prepare("UPDATE thread_turn SET status = 'withdrawn', ended_at = ? WHERE status = 'admitted'").run(NOW.toISOString());
        world.store.handle.prepare("UPDATE thread_turn SET status = 'finished', ended_at = ?, cost_basis = 'unknown' WHERE status = 'running'").run(NOW.toISOString());
      }
      writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
      const { id: sId, paths: sPaths } = await thread(), outside = join(world.dir, "outside"); mkdirSync(join(outside, "provider"), { recursive: true });
      writeFileSync(join(outside, "keep.txt"), "keep\n"); writeFileSync(join(outside, "provider", "keep.txt"), "keep\n"); symlinkSync(outside, join(sPaths.cache, "provider"));
      const first = admit(sId); expect(await startFlexibleTurn(world.store, startInput(first))).toMatchObject({ ok: false, reason: "setup-failed" });
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep\n"); expect(lstatSync(join(sPaths.cache, "provider")).isSymbolicLink()).toBe(true);
      expect(flexibleTurn(world.store, first)).toMatchObject({ status: "unknown" });
      expect(world.store.handle.prepare("SELECT detail FROM action_ledger WHERE action = 'flexible turn refused'").get()!["detail"]).toContain("provider folder isn't a real folder");
      rmSync(join(sPaths.cache, "provider")); rmSync(sPaths.cache, { recursive: true }); symlinkSync(outside, sPaths.cache);
      expect(await startFlexibleTurn(world.store, startInput(admit(sId)))).toMatchObject({ ok: false });
      expect(readFileSync(join(outside, "provider", "keep.txt"), "utf8")).toBe("keep\n"); expect(launches().filter(l => l["thread"] === sId)).toEqual([]);
    } finally { process.env["PATH"] = oldPath; }

    const { id: fId, paths: fPaths } = await thread(), provider = join(fPaths.cache, "provider");
    mkdirSync(join(provider, "old"), { recursive: true }); writeFileSync(join(provider, "old", "keep.txt"), "keep\n");
    for (const state of ["live", "stopping", "unresolved"]) {
      const l = live(fId, fakePid(7), "t7", { state, held: false });
      expect(freshProviderFolder(world.store, fId, fPaths, join(provider, "next")), state).toBe("an earlier agent of the thread isn't proved stopped, so its folders weren't touched");
      world.store.handle.prepare("UPDATE flexible_thread_launch SET state = 'exited', ended_at = ? WHERE id = ?").run(NOW.toISOString(), l);
    }
    expect(freshProviderFolder(world.store, fId, fPaths, join(provider, "next"))).toBeNull();
    expect(existsSync(join(provider, "old"))).toBe(false); expect(existsSync(join(provider, "next"))).toBe(true);

    const ran = join(world.dir, "gate-ran"), gate = (input: string | null) => spawnSync("/bin/sh", ["-c", FLEXIBLE_START_GATE, "toolroll-start-gate", "/bin/sh", "-c", `echo ran > ${JSON.stringify(ran)}; cat`], { input: input ?? "", encoding: "utf8" });
    for (const bad of [null, "go\n", "start"]) expect(gate(bad).status).toBe(125);
    expect(existsSync(ran)).toBe(false); const ok = gate("start\nhello agent\n"); expect(ok.status).toBe(0); expect(ok.stdout).toBe("hello agent\n"); expect(existsSync(ran)).toBe(true);
  }, 60_000);

  test("lowering, network revocation, watcher, cross-process stop, crash recovery & project delete", async () => {
    const { id, paths } = await thread(), turn = admit(id);
    expect(beginFlexibleTurn(world.store, { turn, holder: "h1", clock: () => NOW })).toMatchObject({ ok: true });
    const running = agent(paths, "sh -c 'sleep 30' & sleep 30"), launch = live(id, running.pid, running.start);
    expect(await lowerFlexibleThreadLevel(world.store, { thread: id, by: { name: "alex", generation: gen() }, level: "supervised", clock: () => NOW, io })).toEqual({ ok: true, level: "supervised", stopped: "stopped", message: "Lowered to Supervised; the current step was stopped." });
    await running.closed; expect(flexibleLaunch(world.store, launch)).toMatchObject({ state: "exited", stopReason: "lowered to Supervised" }); expect(flexibleTurn(world.store, turn)).toMatchObject({ status: "interrupted" });
    const ask = (freshProof: boolean, level: "full" | "supervised") => admitFlexibleTurn(world.store, { thread: id, starter: { name: "alex", generation: gen() }, digest, level, freshProof, provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: `r-${level}-${freshProof}`, holder: "h1", clock: () => NOW });
    expect(ask(false, "full")).toMatchObject({ ok: false, reason: "proof-required" }); expect(ask(false, "supervised")).toMatchObject({ ok: false, reason: "level-unavailable" }); expect(ask(true, "full")).toMatchObject({ ok: true });

    const t2 = await thread(), waiting = admit(t2.id);
    expect(await lowerFlexibleThreadLevel(world.store, { thread: t2.id, by: { name: "lee", generation: 1 }, level: "auto", clock: () => NOW })).toMatchObject({ ok: false, reason: "not-owner" });
    expect(await lowerFlexibleThreadLevel(world.store, { thread: t2.id, by: { name: "alex", generation: gen() }, level: "auto", clock: () => NOW })).toMatchObject({ ok: true, stopped: "none" });
    expect(flexibleTurn(world.store, waiting)).toMatchObject({ status: "withdrawn" });
    expect(beginFlexibleTurn(world.store, { turn: waiting, holder: "h1", clock: () => NOW })).toMatchObject({ ok: false, reason: "turn-not-admitted" });
    expect(await startFlexibleTurn(world.store, startInput(waiting))).toMatchObject({ ok: false, reason: "turn-not-admitted" });
    expect(await lowerFlexibleThreadLevel(world.store, { thread: t2.id, by: { name: "alex", generation: gen() }, level: "full", clock: () => NOW })).toMatchObject({ ok: false, reason: "not-lower" });

    const outsider = agent(t2.paths); await new Promise(d => setTimeout(d, 1_100)); // guard: bound a process start is told apart only to the second, so the next agent starts in a later one
    live(t2.id, agent(t2.paths).pid, startIdentityOf(children.at(-1)!.pid!, io)!, { level: "auto" });
    expect(await lowerFlexibleThreadLevel(world.store, { thread: t2.id, by: { name: "alex", generation: gen() }, level: "supervised", clock: () => NOW, io })).toMatchObject({ ok: true, stopped: "pending", message: expect.stringContaining("Some of the agent's processes are still running") });
    expect(alive(outsider.pid)).toBe(true); expect(unsettledLaunch(world.store, t2.id)!.state).toBe("unresolved");
    process.kill(-outsider.pid, "SIGKILL"); await outsider.closed;
    expect(await recoverFlexibleLaunchesOf(world.store, { holder: "h1", clock: () => NOW, io })).toMatchObject({ ok: true, settled: 1, unresolved: 0 });
    expect(unsettledLaunch(world.store, t2.id)).toBeNull();

    let tries = 0; onLaunchStopped("a".repeat(32), () => { tries++; if (tries === 1) throw new Error("busy"); });
    expect(await revokeLaunch("a".repeat(32))).toBe(1); expect(await revokeLaunch("a".repeat(32))).toBe(0); expect(tries).toBe(2);

    const { id: rId, paths: rPaths } = await thread(), r1 = agent(rPaths), l1 = live(rId, r1.pid, r1.start, { held: false });
    expect(await stopFlexibleThreadAgent(world.store, { id: rId, reason: "test", io })).toMatchObject({ ok: false, why: "the Toolroll process that started it hasn't confirmed its network handles closed yet" });
    await r1.closed; expect(flexibleLaunch(world.store, l1)).toMatchObject({ state: "unresolved", networkClosedAt: null });
    expect(await stopFlexibleThreadAgent(world.store, { id: rId, reason: "test", io, holderGone: true })).toMatchObject({ ok: true });
    const r2 = agent(rPaths), l2 = live(rId, r2.pid, r2.start); let failing = true; onLaunchStopped(l2, () => { if (failing) throw new Error("proxy wouldn't close"); });
    expect(await stopFlexibleThreadAgent(world.store, { id: rId, reason: "test", io })).toMatchObject({ ok: false, why: "1 of its network handles couldn't be closed yet; Toolroll keeps trying" });
    await r2.closed; failing = false; expect(await stopFlexibleThreadAgent(world.store, { id: rId, reason: "test", io })).toMatchObject({ ok: true }); expect(flexibleLaunch(world.store, l2)!.networkClosedAt).not.toBeNull();

    const r0 = agent(rPaths), l0 = live(rId, r0.pid, r0.start, { held: false });
    world.store.handle.prepare("UPDATE flexible_thread_launch SET state = 'unresolved' WHERE id = ?").run(l0);
    let fails = 5, wClosed = 0; const flaky = new Proxy(world.store, { get(t, p) { if (p === "handle" && fails > 0) { fails--; throw new Error("database is locked"); } const v = Reflect.get(t, p) as unknown; return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v; } });
    onLaunchStopped(l0, () => { wClosed++; }); const stopW0 = watchLaunch(flaky, l0, rPaths.folder, io, 50);
    try { await until(() => wClosed === 1 && flexibleLaunch(world.store, l0)!.networkClosedAt !== null); expect(fails).toBe(0); } finally { stopW0(); }
    process.kill(-r0.pid, "SIGKILL"); await r0.closed;

    const { id: pId, paths: pPaths } = await thread(), pTurn = admit(pId); expect(beginFlexibleTurn(world.store, { turn: pTurn, holder: "h1", clock: () => NOW })).toMatchObject({ ok: true });
    const pRun = agent(pPaths), pLaunch = live(pId, pRun.pid, pRun.start, { held: false }), made = await startFlexibleRelay(world.store, { thread: pId });
    if ("ok" in made) throw new Error(made.message);
    const ep = made.issue({ thread: pId, turn: pTurn, launch: pLaunch }), call = () => fetch(`${made.url}/v1/messages`, { method: "POST", headers: { authorization: `Bearer ${ep.token}`, "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 1, messages: [] }) });
    let proxyClosed = 0; onLaunchStopped(pLaunch, () => { proxyClosed++; }); const stopW = watchLaunch(world.store, pLaunch, pPaths.folder, io, 100);
    try {
      expect((await call()).status).toBe(403);
      const stopped = await new Promise<string>((resolve, reject) => execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", SECOND_HOLDER], { cwd: fileURLToPath(new URL("../..", import.meta.url)), timeout: 60_000, env: { ...process.env, FLEXIBLE_SECOND: JSON.stringify({ file: world.databaseFile, thread: pId, modules: { store: new URL("../store.ts", import.meta.url).href, fence: new URL("./fence.ts", import.meta.url).href } }) } }, (e, o, err) => e === null ? resolve(o) : reject(new Error(`${e.message}\n${err}`))));
      const result = JSON.parse(stopped) as { ok: boolean; why?: string }; await pRun.closed; expect((await call()).status).toBe(401);
      await until(() => proxyClosed === 1); await until(() => flexibleLaunch(world.store, pLaunch)!.networkClosedAt !== null);
      if (!result.ok) { expect(result.why).toBe("the Toolroll process that started it hasn't confirmed its network handles closed yet"); expect(await stopFlexibleThreadAgent(world.store, { id: pId, reason: "test", io })).toMatchObject({ ok: true }); }
      expect(flexibleLaunch(world.store, pLaunch)!.state).toBe("exited"); expect(flexibleTurn(world.store, pTurn)!.status).toBe("interrupted");
    } finally { stopW(); await made.close(); }

    const { id: cId, paths: cPaths } = await thread(), cTurn = admit(cId, { holder: "gone" }); expect(beginFlexibleTurn(world.store, { turn: cTurn, holder: "gone", clock: () => NOW })).toMatchObject({ ok: true });
    world.store.handle.prepare(`INSERT INTO flexible_thread_launch (id, thread, provider, level, fence_digest, holder, host, marker, state, started_at) VALUES (?, ?, 'claude', 'full', ?, 'gone', 'here', ?, 'spawning', ?)`).run("d".repeat(32), cId, "f".repeat(32), "9".repeat(32), NOW.toISOString());
    expect(await recoverFlexibleLaunchesOf(world.store, { holder: "gone", clock: () => NOW, io })).toEqual({ ok: true, settled: 1, unresolved: 0, withdrawn: 0, interrupted: 1 });
    expect(flexibleLaunch(world.store, "d".repeat(32))).toMatchObject({ state: "exited", endDetail: "its start gate never opened, so its agent never ran" }); expect(flexibleTurn(world.store, cTurn)!.status).toBe("interrupted");

    const busy = agent(cPaths); live(cId, busy.pid, busy.start);
    expect(await removeFlexibleThread(world.store, { id: cId, by: "alex", now: NOW, io })).toMatchObject({ ok: false, reason: "thread-running" });
    process.kill(-busy.pid, "SIGKILL"); await busy.closed; world.store.handle.prepare("DELETE FROM flexible_thread_launch").run();
  }, 60_000);

  test("folder survivor & open thread block removal and project delete until gone", async () => {
    const { id: cId, paths: cPaths } = await thread(), sFile = join(world.dir, "survivor.pid");
    const leader = agent(cPaths, `perl -MPOSIX -e 'exit if fork; POSIX::setsid(); exit if fork; open(my $f, ">", "${sFile}"); print $f $$; close $f; sleep 30'; sleep 0.3`);
    live(cId, leader.pid, leader.start); await leader.closed; await until(() => existsSync(sFile));
    const survivor = Number(readFileSync(sFile, "utf8"));
    expect(projectRunning(world.store, world.project, NOW)).toEqual(["a Flexible thread's agent is still running", "1 Flexible thread is still open (remove it first)"]);
    expect(await removeFlexibleThread(world.store, { id: cId, by: "alex", now: NOW, io })).toMatchObject({ ok: false, reason: "thread-running", message: expect.stringContaining(`process ${survivor} is using the thread's folder`) });
    expect(alive(survivor)).toBe(true); expect(existsSync(cPaths.folder)).toBe(true);
    process.kill(survivor, "SIGKILL"); await until(() => !alive(survivor));
    expect(await removeFlexibleThread(world.store, { id: cId, by: "alex", now: NOW, io })).toMatchObject({ ok: true }); expect(existsSync(cPaths.folder)).toBe(false);

    const { id: dId } = await thread();
    expect(await deleteProject(world.store, world.project, { actor: "alex", via: "command line", now: NOW, evidenceRoot: null, poolRoot: null })).toMatchObject({ ok: false, reason: "running", said: "Nothing was deleted: 1 Flexible thread is still open (remove it first). Stop it, then try again." });
    expect(await removeFlexibleThread(world.store, { id: dId, by: "alex", now: NOW, io })).toMatchObject({ ok: true });
    expect(await deleteProject(world.store, world.project, { actor: "alex", via: "command line", now: NOW, evidenceRoot: null, poolRoot: null })).toMatchObject({ ok: true });
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_thread").get()!["n"]).toBe(0);
  }, 30_000);
});

const SECOND_HOLDER = `const e=JSON.parse(process.env.FLEXIBLE_SECOND);const{openStore}=await import(e.modules.store);const{stopFlexibleThreadAgent}=await import(e.modules.fence);const s=openStore(e.file);const r=await stopFlexibleThreadAgent(s,{id:e.thread,reason:"stopped from another process"});s.close();process.stdout.write(JSON.stringify(r));`;
