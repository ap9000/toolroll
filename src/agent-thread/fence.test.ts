import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { insertFakeLaunch } from "./_test-kit.js";
import * as fn from "./fence.js";
import * as gw from "./git-workspace.js";
import { flexibleLaunch, holdLaunch, onLaunchStopped, realCustodyIO, watchLaunch, type CustodyIO, type ProcRow } from "./custody.js";
import { FLEXIBLE_PROVEN, admitFlexibleTurn, flexibleTurn, setFlexibleSetting, type FlexibleTerms } from "./guards.js";
import * as s from "./session.js";
import { agentFence, PROTECTED_DIRS, PROTECTED_FILES, srtTermsOf } from "../agent-fence.js";
import { startEgressProxy, type EgressProxy } from "../egress.js";
import { identityFrom, projectGitIdentity, THREAD_IDENTITY } from "../git-identity.js";
import { recordAppFolderCheck } from "../protected-storage.js";
import { openStore } from "../store.js";
import { removeStandInSignIn, standInSignIn } from "../../test/flexible-sign-in-kit.js";
import { seedFlexibleTerms, tgit, threadWorld, tid, until, type ThreadWorld } from "../../test/flexible-thread-world.js";
import { fakePid } from "../../test/fake-pid.js";

vi.mock("./guards.js", async original => ({ ...await original<typeof import("./guards.js")>(), flexibleAvailable: () => true }));
const fenceHere = vi.hoisted(() => ({ off: false }));
vi.mock("../agent-fence.js", async importOriginal => {
  const real = await importOriginal<typeof import("../agent-fence.js")>();
  return { ...real, macosFenceAvailable: (...args: Parameters<typeof real.macosFenceAvailable>) => !fenceHere.off && real.macosFenceAvailable(...args), linuxFenceAvailable: (...args: Parameters<typeof real.linuxFenceAvailable>) => !fenceHere.off && real.linuxFenceAvailable(...args) };
});

const NOW = new Date("2026-11-14T12:00:00.000Z"), STORAGE = { names: [], denies: [] }, NETWORK = { proxyPort: 41_000, token: "run-token" }, LAUNCH = { provider: "claude", level: "full", turn: null, holder: "h1" } as const;
const unsetConfig = (repo: string, key: string) => { try { tgit(repo, "config", "--unset-all", key); } catch {} };

describe("the thread fence's terms", () => {
  let world: ThreadWorld;
  const launches = () => Number(world.store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_thread_launch").get()!["n"]);
  beforeEach(() => { world = threadWorld(); fenceHere.off = false; });
  afterEach(() => { world.store.close(); rmSync(world.dir, { recursive: true, force: true }); });
  const made = async (base = "HEAD") => { const r = await gw.prepareFlexibleThread(world.store, { repo: world.project, base, by: "alex", now: NOW }); if (!r.ok) throw new Error(r.message); return r; };

  test("codingSessionPermissions fails closed without state folder and produces read-only config for real worktrees", async () => {
    const permsFn = fn.codingSessionPermissions(world.store, join(world.state, "worktrees")), memoryStore = openStore(":memory:");
    try { expect(await fn.codingSessionPermissions(memoryStore, join(world.state, "worktrees"))({ repo: world.project, worktree: world.project })).toEqual({ problem: "The coding session has no state folder to fence, so it was not started." }); } finally { memoryStore.close(); }
    const wtRoot = join(world.state, "worktrees"), wt = join(wtRoot, "wt-1"); mkdirSync(wtRoot, { recursive: true });
    tgit(world.project, "worktree", "add", "-q", "-b", "toolroll/wt-1", wt, "HEAD");
    const blocked = join(world.dir, "external-session");
    recordAppFolderCheck(world.store, { status: "complete", targets: [blocked] }, "alex", NOW);
    const perms = await permsFn({ repo: world.project, worktree: wt }); expect("config" in perms).toBe(true);
    if ("config" in perms) {
      expect(perms.config["default_permissions"]).toBe("standing-orders");
      expect(perms.config["permissions.standing-orders.extends"]).toBe(":workspace");
      const filesystem = perms.config["permissions.standing-orders.filesystem"] as Record<string, string>;
      expect(filesystem).toBeDefined();
      expect(filesystem[blocked]).toBe(process.platform === "darwin" ? "deny" : undefined);
    }
  });

  test("no keychain, proxy only, denies home credentials, state and sibling repos; writes only thread folders", async () => {
    const { thread, paths } = await made(), fenced = fn.flexibleThreadFence(world.store, { id: thread.id, network: NETWORK, storage: STORAGE }); if (!fenced.ok) throw new Error(fenced.message);
    const grants = fenced.launch.fenceGrants, terms = srtTermsOf(fenced.launch.fence, grants), home = realpathSync(homedir());
    expect(grants.keychain).toBeUndefined(); expect(fenced.launch.confinement).toBe("required"); expect(terms.keychain).toBeUndefined();
    expect(terms.network).toEqual({ kind: "proxy", httpPort: NETWORK.proxyPort, token: NETWORK.token, localServices: false, unixSockets: [] });
    expect(terms.writeConfig.allowOnly).not.toContain("/tmp/claude"); expect(terms.writeConfig.allowOnly).not.toContain("/private/tmp/claude");
    for (const p of [paths.repo, paths.tmp, paths.cache]) expect(terms.writeConfig.allowOnly).toContain(p);
    expect(terms.writeConfig.allowOnly.some(p => p === "/" || p === paths.folder || p === paths.home || p.startsWith(world.project))).toBe(false);
    for (const p of [join(paths.repo, ".git", "config"), join(paths.repo, ".git", "hooks"), join(paths.repo, ".git", "objects", "info", "alternates"), paths.home]) expect(terms.writeConfig.denyWithinAllow).toContain(p);
    for (const n of [".ssh", ".aws", ".config/gh", ".git-credentials", ".netrc", ".docker/config.json", ".npmrc", ".kube", ".gnupg", ".claude", ".claude.json", ".codex", ".gemini"]) expect(terms.readConfig.denyOnly, n).toContain(join(home, n));
    expect(fn.threadCredentialPaths(home)).toContain(join(home, ".pypirc"));
    for (const p of [world.project, world.other, world.databaseFile, join(world.state, "threads"), world.state]) expect(terms.readConfig.denyOnly, p).toContain(p);
    expect(terms.readConfig.allowWithinDeny).toContain(world.objects); expect(terms.readConfig.allowWithinDeny).not.toContain(join(world.project, ".git"));
    for (const p of [paths.repo, paths.tmp, paths.cache, paths.home]) expect(terms.readConfig.allowWithinDeny).toContain(p);
    expect(terms.readConfig.allowWithinDeny).not.toContain(paths.folder); expect(terms.writeConfig.denyWithinAllow).not.toContain(world.state);
    for (const n of [...PROTECTED_FILES, ...PROTECTED_DIRS].filter(one => !one.startsWith(".git/"))) { expect(existsSync(join(paths.repo, n)), n).toBe(true); expect(terms.writeConfig.denyWithinAllow, n).toContain(join(paths.repo, n)); }
    expect(terms.writeConfig.denyWithinAllow).toContain(join(paths.repo, ".git", "info", "exclude"));
  });

  test("protected placeholders stay clean and project files stay untouched; links at protected names refuse", async () => {
    writeFileSync(join(world.project, ".npmrc"), "registry=https://registry.example.invalid/\n"); tgit(world.project, "add", ".npmrc"); tgit(world.project, "commit", "-qm", "npmrc");
    const { paths } = await made();
    expect(readFileSync(join(paths.repo, ".npmrc"), "utf8")).toBe("registry=https://registry.example.invalid/\n");
    expect(readFileSync(join(paths.repo, ".envrc"), "utf8")).toBe(""); expect(readFileSync(join(paths.repo, ".mcp.json"), "utf8")).toBe("{}\n"); expect(readFileSync(join(paths.repo, ".claude", "settings.json"), "utf8")).toBe("{}\n");
    expect(tgit(paths.repo, "status", "--porcelain", "--untracked-files=all")).toBe(""); expect(readFileSync(join(paths.repo, ".git", "info", "exclude"), "utf8")).not.toContain("/.npmrc\n");
    symlinkSync(join(world.dir, "elsewhere"), join(world.project, ".envrc")); tgit(world.project, "add", ".envrc"); tgit(world.project, "commit", "-qm", "link");
    expect(await gw.prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW })).toMatchObject({ ok: false, reason: "setup-failed" });
  });

  test("codex threads refused; threads folder symlinks/unwritable refused; provider credentials denied", async () => {
    const { thread } = await made(); expect(fn.flexibleThreadCodexProfile(world.store, { id: thread.id, network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "codex-unsupported" });
    const home = realpathSync(homedir());
    for (const [n, text] of [[".claude.json", "{}"], [join(".claude", ".credentials.json"), "{}"], [join(".codex", "auth.json"), "{}"]] as const) { mkdirSync(join(home, n, ".."), { recursive: true }); writeFileSync(join(home, n), text); }
    const fenced = fn.flexibleThreadFence(world.store, { id: thread.id, network: NETWORK, storage: STORAGE }); if (!fenced.ok) throw new Error(fenced.message);
    const terms = srtTermsOf(fenced.launch.fence, fenced.launch.fenceGrants);
    for (const n of [".claude", ".claude.json", ".codex", ".gemini"]) expect(terms.readConfig.denyOnly, n).toContain(join(home, n));
    for (const n of [".claude.json", join(".claude", ".credentials.json"), ".codex"]) expect(fenced.launch.fenceGrants.writeDenies, n).toContain(join(home, n));
    expect(terms.writeConfig.allowOnly.some(p => p.startsWith(join(home, ".claude")))).toBe(false);
    const fresh = join(world.dir, "fresh-state"); mkdirSync(fresh);
    expect(agentFence({ databaseFile: join(fresh, "orders.db"), worktree: null, home: homedir() })).toContain(join(fresh, "threads")); expect(existsSync(join(fresh, "threads"))).toBe(true);
    if (process.getuid?.() !== 0) {
      const locked = join(world.dir, "locked-state"); mkdirSync(locked, { mode: 0o500 }); const said = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try { expect(agentFence({ databaseFile: join(locked, "orders.db"), worktree: null, home: homedir() })).toContain(join(locked, "threads")); expect(said.mock.calls.map(c => String(c[0])).join("")).toMatch(/couldn't make .*threads .*no Flexible thread starts/); } finally { said.mockRestore(); chmodSync(locked, 0o700); }
    }
    const elsewhere = join(world.dir, "elsewhere"); mkdirSync(elsewhere); rmSync(join(world.state, "threads"), { recursive: true, force: true }); symlinkSync(elsewhere, join(world.state, "threads"));
    const said2 = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try { const f = agentFence({ databaseFile: world.databaseFile, worktree: null, home: homedir() }); expect(f).toContain(join(world.state, "threads")); expect(f).not.toContain(elsewhere); expect(said2.mock.calls.map(c => String(c[0])).join("")).toMatch(/threads isn't a folder \(a link\?\); it is denied by name and never followed/); } finally { said2.mockRestore(); }
    expect(await gw.prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW })).toMatchObject({ ok: false, reason: "setup-failed" }); expect(readdirSync(elsewhere)).toEqual([]);
  });

  test.each([["no proxy port", { proxyPort: 0, token: "t" }], ["no proxy token", { proxyPort: 41_000, token: "" }]])("refused without proxy: %s", async (_n, network) => {
    const { thread } = await made(); expect(fn.flexibleThreadFence(world.store, { id: thread.id, network, storage: STORAGE })).toMatchObject({ ok: false, reason: "network-required" });
  });

  test.each([
    ["threads folder swapped with link", (_p: ReturnType<typeof gw.flexibleThreadPaths>, w: ThreadWorld) => { renameSync(join(w.state, "threads"), join(w.state, "threads-m")); symlinkSync(join(w.state, "threads-m"), join(w.state, "threads")); }],
    ["folder replaced by link", (p: ReturnType<typeof gw.flexibleThreadPaths>) => { renameSync(p.folder, `${p.folder}.m`); symlinkSync(`${p.folder}.m`, p.folder); }],
    ["repo replaced by link", (p: ReturnType<typeof gw.flexibleThreadPaths>, w: ThreadWorld) => { rmSync(p.repo, { recursive: true }); symlinkSync(w.project, p.repo); }],
    ["alternates moved", (p: ReturnType<typeof gw.flexibleThreadPaths>, w: ThreadWorld) => writeFileSync(join(p.repo, ".git", "objects", "info", "alternates"), `${join(w.other, ".git", "objects")}\n`)],
    [".git made pointer", (p: ReturnType<typeof gw.flexibleThreadPaths>, w: ThreadWorld) => { rmSync(join(p.repo, ".git"), { recursive: true }); writeFileSync(join(p.repo, ".git"), `gitdir: ${join(w.project, ".git")}\n`); }],
    ["temp made link", (p: ReturnType<typeof gw.flexibleThreadPaths>, w: ThreadWorld) => { rmSync(p.tmp, { recursive: true }); symlinkSync(w.state, p.tmp); }],
    ["placeholder removed", (p: ReturnType<typeof gw.flexibleThreadPaths>) => rmSync(join(p.repo, ".envrc"))],
    ["placeholder linked", (p: ReturnType<typeof gw.flexibleThreadPaths>, w: ThreadWorld) => { rmSync(join(p.repo, ".yarnrc.yml")); symlinkSync(join(w.dir, "x"), join(p.repo, ".yarnrc.yml")); }],
    ["protected dir replaced by file", (p: ReturnType<typeof gw.flexibleThreadPaths>) => { rmSync(join(p.repo, ".vscode"), { recursive: true }); writeFileSync(join(p.repo, ".vscode"), ""); }],
  ])("refused when folder tampered: %s", async (_n, spoil) => {
    const { thread, paths } = await made(); spoil(paths, world);
    expect(fn.flexibleThreadFence(world.store, { id: thread.id, network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "thread-folder-changed" });
  });

  test("refused for unknown/removed threads and projects, including repos.json registry", async () => {
    const { thread } = await made(), registry = join(world.state, "repos.json");
    expect(fn.flexibleThreadFence(world.store, { id: "0".repeat(32), network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "thread-unknown" });
    expect(fn.flexibleThreadFence(world.store, { id: "../../etc", network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "thread-unknown" });
    world.store.handle.prepare("DELETE FROM project WHERE path = ?").run(world.project);
    expect(fn.flexibleThreadFence(world.store, { id: thread.id, network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "not-a-project" });
    writeFileSync(registry, JSON.stringify({ version: 2, repos: [world.other, `${world.project}/`], roots: [world.project] }));
    expect(await gw.prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW })).toMatchObject({ ok: false, reason: "not-a-project" });
    writeFileSync(registry, JSON.stringify({ version: 2, repos: [world.project], roots: [] }));
    const regThread = await gw.prepareFlexibleThread(world.store, { repo: world.project, base: "HEAD", by: "alex", now: NOW }); if (!regThread.ok) throw new Error(regThread.message);
    expect(fn.flexibleThreadFence(world.store, { id: regThread.thread.id, network: NETWORK, storage: STORAGE })).toMatchObject({ ok: true });
    writeFileSync(registry, "{ not json"); expect(fn.flexibleThreadFence(world.store, { id: regThread.thread.id, network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "not-a-project" });
    world.store.upsertProject(world.project, "shop", NOW);
    expect(await gw.removeFlexibleThread(world.store, { id: thread.id, by: "alex", now: NOW })).toMatchObject({ ok: true });
    expect(fn.flexibleThreadFence(world.store, { id: thread.id, network: NETWORK, storage: STORAGE })).toMatchObject({ ok: false, reason: "thread-not-ready" });
  });

  test("env strips secrets, commit identity uses project config or neutral fallback, missing sandbox refuses", async () => {
    const { thread, paths } = await made();
    const env = fn.flexibleThreadEnv(paths, { HTTPS_PROXY: "http://x:t@127.0.0.1:41000" }, { PATH: "/usr/bin", SSH_AUTH_SOCK: "/tmp/a.sock", GH_TOKEN: "t", ANTHROPIC_API_KEY: "k", AWS_SECRET_ACCESS_KEY: "s", OPENAI_API_KEY: "o", GIT_ASKPASS: "/x", LANG: "C", EMAIL: "me@host.local" });
    expect(Object.keys(env).filter(n => /SSH_AUTH|TOKEN|API_KEY|SECRET|ASKPASS/.test(n))).toEqual([]);
    expect(env).toMatchObject({ PATH: "/usr/bin", LANG: "C", TMPDIR: paths.tmp, GIT_TERMINAL_PROMPT: "0", HTTPS_PROXY: "http://x:t@127.0.0.1:41000", GIT_AUTHOR_NAME: "Toolroll thread", GIT_AUTHOR_EMAIL: "thread@toolroll.local" });
    expect(env["EMAIL"]).toBeUndefined();
    const identity = async () => { const r = await projectGitIdentity(world.project, THREAD_IDENTITY); return r.ok ? r.identity : r.why; };
    for (const [cfg, expected] of [[{}, THREAD_IDENTITY], [{ "user.email": "sam@example.com" }, { name: "Toolroll thread", email: "sam@example.com" }], [{ "user.name": "Sam Lee", "user.email": "sam@example.com" }, { name: "Sam Lee", email: "sam@example.com" }], [{ "user.name": "Sam <e@x>", "user.email": "sam@example.com" }, { name: "Toolroll thread", email: "sam@example.com" }], [{ "user.name": "Sam\u0085Lee", "user.email": "sam\u202e@example.com" }, THREAD_IDENTITY]] as [Record<string, string>, { name: string; email: string }][]) {
      for (const k of ["user.name", "user.email"]) unsetConfig(world.project, k);
      for (const [k, v] of Object.entries(cfg)) tgit(world.project, "config", k, v);
      expect(await identity()).toEqual(expected);
    }
    tgit(world.project, "config", "include.path", join(world.dir, "elsewhere")); expect(typeof await identity()).toBe("string"); unsetConfig(world.project, "include.path");
    const home = join(world.dir, "home"), xdg = join(world.dir, "xdg"); mkdirSync(home); mkdirSync(join(xdg, "git"), { recursive: true });
    writeFileSync(join(home, ".gitconfig"), `[user]\n\tname = Sam Global\n[include]\n\tpath = ${join(world.dir, "inc")}\n`);
    writeFileSync(join(xdg, "git", "config"), "[user]\n\tname = Sam Xdg\n\temail = xdg@example.com\n");
    expect(identityFrom("user.email\nsam@example.com\0", THREAD_IDENTITY, home, {})).toEqual({ name: "Sam Global", email: "sam@example.com" });
    expect(identityFrom("", THREAD_IDENTITY, home, { XDG_CONFIG_HOME: xdg })).toEqual({ name: "Sam Global", email: "xdg@example.com" });
    world.store.setUnfencedAgentsAllowed(true, "alex", NOW); fenceHere.off = true;
    expect(await fn.flexibleThreadSpawn(world.store, { id: thread.id, network: NETWORK, storage: STORAGE, proxyEnv: {}, launch: LAUNCH, beforeOpen: () => null }, "/bin/sh", ["-c", "echo ran"])).toMatchObject({ ok: false, reason: "containment" });
    fenceHere.off = false;
    expect(await fn.flexibleThreadSpawn(world.store, { id: thread.id, network: NETWORK, storage: STORAGE, proxyEnv: {}, launch: LAUNCH, beforeOpen: () => null }, "/bin/sh", ["-c", "echo ran"], process.platform === "darwin" ? "linux" : "darwin")).toMatchObject({ ok: false, reason: "containment" });
    expect(launches()).toBe(0); expect(gw.flexibleThread(world.store, thread.id)!.livePid).toBeNull();
  });
});

describe("flexible launcher and per-launch proxy lifecycle", () => {
  const L_NOW = new Date("2026-11-15T10:00:00.000Z"), T1 = tid(1), io = realCustodyIO(() => null);
  let world: ThreadWorld, digest: string;
  const launchers: fn.FlexibleLauncher[] = [], sessionsOpen: s.FlexibleSessions[] = [];
  beforeEach(() => {
    world = threadWorld(); world.store.saveApprover("pat", "hash-p", L_NOW); setFlexibleSetting(world.store, true, "pat", L_NOW);
    const folder = join(world.state, "threads", T1); mkdirSync(folder, { recursive: true, mode: 0o700 }); chmodSync(join(world.state, "threads"), 0o700);
    world.store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, 'pat', ?, 'ready')").run(T1, world.project, world.second, `refs/toolroll/threads/${T1}/base`, folder, L_NOW.toISOString());
  });
  afterEach(async () => {
    for (const one of launchers.splice(0)) { try { await one.close(); } catch {} }
    for (const one of sessionsOpen.splice(0)) { for (const t of one.threads.values()) await t.relay?.close(); one.catalog.close(); }
    world.store.close(); rmSync(world.dir, { recursive: true, force: true });
  });
  const plantTerms = (caps: Partial<FlexibleTerms["caps"]> = {}) => { world.store.handle.prepare("DELETE FROM flexible_terms WHERE repo = ?").run(world.project); ({ digest } = seedFlexibleTerms(world.store, world.project, "pat", L_NOW, { network: world.store.projectNetwork(world.project).mode === "open" ? "open" : "confined", caps })); };
  function counted(storage: () => Promise<{ names: string[]; denies: string[] }> = async () => STORAGE) {
    const asked: { hosts: readonly string[]; open?: true }[] = [], proxies: EgressProxy[] = [];
    const made = fn.createFlexibleLauncher(world.store, { storage, startProxy: async o => { asked.push(o); const p = await startEgressProxy(o); proxies.push(p); return p; } });
    if (!("prepare" in made)) throw new Error(made.message); launchers.push(made); return { launcher: made, asked, proxies };
  }
  const listening = (port: number) => new Promise<boolean>(done => { const c = connect(port, "127.0.0.1", () => { c.destroy(); done(true); }); c.on("error", () => done(false)); });
  const liveLaunch = (offset: number) => {
    const launch = insertFakeLaunch(world.store, { id: tid(0xa0 + offset), thread: T1, pid: fakePid(offset), now: L_NOW });
    holdLaunch(launch, Object.assign(new EventEmitter(), { pid: fakePid(offset), exitCode: 0, signalCode: null, kill: () => false }) as unknown as ChildProcess);
    return launch;
  };

  const fakeProxy = (close: () => Promise<void>) => ({ url: "http://run:x@127.0.0.1:1", secret: "x", port: 1, counts: () => ({ connections: 0, refused: 0, hosts: [], otherHosts: 0 }), close });
  test("a flexible launch reads the app blocks saved since the launcher was created", async () => {
    const made = fn.createFlexibleLauncher(world.store, { startProxy: async () => fakeProxy(async () => {}) });
    if (!("prepare" in made)) throw new Error(made.message);
    launchers.push(made);
    const blocked = join(world.dir, "external-session");
    recordAppFolderCheck(world.store, { status: "complete", targets: [blocked] }, "pat", L_NOW);
    const prepared = await made.prepare({ id: T1, repo: world.project });
    if (!prepared.ok) throw new Error(prepared.message);
    expect(prepared.storage.denies.includes(blocked)).toBe(process.platform === "darwin");
  });

  test("network modes, launcher start order, idempotent close, open network, and refusals", async () => {
    writeFileSync(join(world.project, "package.json"), "{}\n");
    world.store.setProjectNetwork(world.project, { mode: "allowlist", hosts: ["api.example.com"], loopback: "any" }, "pat", L_NOW);
    const confined = fn.flexibleThreadNetwork(world.store, world.project); expect(confined).toMatchObject({ mode: "allowlist", loopback: "proxy-only" }); if ("ok" in confined) return;
    expect(confined.hosts).toContain("api.example.com"); expect(confined.hosts).toContain("registry.npmjs.org");
    expect(confined.hosts.filter(h => /anthropic|openai|googleapis|openrouter/.test(h))).toEqual([]);
    const order: string[] = [], { launcher, asked, proxies } = counted(async () => { order.push("storage"); return STORAGE; });
    const prepared = await launcher.prepare({ id: T1, repo: world.project }); if (!prepared.ok) throw new Error(prepared.message);
    order.push("proxy"); expect(order).toEqual(["storage", "proxy"]); expect(asked).toEqual([{ hosts: confined.hosts }]);
    expect(prepared.network.proxyEnv["HTTPS_PROXY"]).toBe(proxies[0]!.url); expect(prepared.network.proxyEnv["NO_PROXY"]).toBe("");
    expect(launcher.open()).toBe(1); expect(await listening(prepared.network.proxyPort)).toBe(true);
    await prepared.network.close(); await prepared.network.close(); expect(launcher.open()).toBe(0); expect(await listening(prepared.network.proxyPort)).toBe(false);
    world.store.setProjectNetwork(world.project, { mode: "open", hosts: [], loopback: "any" }, "pat", L_NOW);
    const openNet = fn.flexibleThreadNetwork(world.store, world.project); expect(openNet).toEqual({ version: 1, mode: "open", hosts: [], loopback: "proxy-only" });
    if (!("ok" in openNet)) expect(fn.flexibleNetworkDigest(openNet)).not.toBe(fn.flexibleNetworkDigest(confined));
    expect((await launcher.prepare({ id: T1, repo: world.project })).ok).toBe(true); expect(asked.at(-1)).toEqual({ hosts: [], open: true });
    const bad = counted(async () => { throw new Error("walk unfinished"); });
    expect(await bad.launcher.prepare({ id: T1, repo: world.project })).toMatchObject({ ok: false, reason: "storage" });
    expect(await launcher.prepare({ id: T1, repo: world.project }, { network: fn.flexibleNetworkDigest(confined) })).toMatchObject({ ok: false, reason: "network-changed" });
    await launcher.close(); expect(await launcher.prepare({ id: T1, repo: world.project })).toMatchObject({ ok: false, reason: "no-network" }); expect(bad.asked).toEqual([]);
  });

  test("Linux: a sandbox seen by the watcher is saved and read back, so a stray that joined it later is still stopped", async () => {
    const ns = "pid:[4026532042]", launch = liveLaunch(3), [leader, inside, stray] = [fakePid(3), fakePid(31), fakePid(32)];
    const row = (pid: number, start: string, pgid = pid, ppid = 1): ProcRow => ({ pid, ppid, pgid, uid: 501, start, zombie: false });
    const table = new Map([[leader, row(leader, "t1")], [inside, row(inside, "t2", leader, leader)]]), killed: number[] = [];
    const linux: CustodyIO = { ...io, platform: "linux", self: fakePid(1000), identityBound: true, table: () => [...table.values()], holdersOf: () => [],
      namespaceOf: pid => pid === inside || pid === stray ? ns : "pid:[4026531836]", sleep: async () => {},
      signal: (targets, signal) => new Map(targets.map(t => { if (signal === "SIGKILL") { table.delete(t.pid); killed.push(t.pid); } return [t.pid, "sent" as const]; })) };
    const stopWatching = watchLaunch(world.store, launch, join(world.state, "threads", T1), linux, 20);
    try { await until(() => flexibleLaunch(world.store, launch)!.namespaces.length > 0, "the sandbox saved", 2_000); } finally { stopWatching(); }
    expect(flexibleLaunch(world.store, launch)!.namespaces).toEqual([`${ns}@t2`]);
    // It left the agent's group and parent, and no scan had seen it: only the saved sandbox finds it.
    table.delete(leader); table.set(stray, row(stray, "t3"));
    expect(await fn.stopFlexibleThreadAgent(world.store, { id: T1, reason: "the person stopped it", clock: () => L_NOW, io: linux })).toMatchObject({ ok: true, launch });
    expect(killed).toContain(stray);
  });

  test("stop, crash, watchLaunch, and launcher.close close every proxy", async () => {
    const { launcher } = counted(), p1 = await launcher.prepare({ id: T1, repo: world.project }); if (!p1.ok) throw new Error(p1.message);
    const l1 = liveLaunch(1); onLaunchStopped(l1, p1.network.close);
    expect(await fn.stopFlexibleThreadAgent(world.store, { id: T1, reason: "the person stopped it", clock: () => L_NOW, io })).toMatchObject({ ok: true, launch: l1 });
    expect(flexibleLaunch(world.store, l1)?.state).toBe("exited"); expect(await listening(p1.network.proxyPort)).toBe(false);
    const p2 = await launcher.prepare({ id: T1, repo: world.project }); if (!p2.ok) throw new Error(p2.message);
    const l2 = liveLaunch(2); onLaunchStopped(l2, p2.network.close);
    const stopW = watchLaunch(world.store, l2, join(world.state, "threads", T1), io, 20);
    try { expect(launcher.open()).toBe(1); world.store.handle.prepare("UPDATE flexible_thread_launch SET state = 'stopping' WHERE id = ?").run(l2); await until(() => launcher.open() === 0, "proxy close", 2_000); expect(await listening(p2.network.proxyPort)).toBe(false); expect(flexibleLaunch(world.store, l2)?.networkClosedAt).not.toBeNull(); } finally { stopW(); }
    const ports: number[] = []; for (let n = 0; n < 3; n++) { const one = await launcher.prepare({ id: T1, repo: world.project }); if (one.ok) ports.push(one.network.proxyPort); }
    expect(launcher.open()).toBe(3); await launcher.close(); expect(launcher.open()).toBe(0);
    for (const port of ports) expect(await listening(port)).toBe(false);
  });

  test("beginFlexibleThreadTurn withdraws turn and closes proxy on unproven level or moved network", async () => {
    plantTerms(); const opened = s.openFlexibleSessions(world.store); if (!opened.ok) throw new Error(opened.message); sessionsOpen.push(opened.sessions);
    const { launcher, asked, proxies } = counted();
    const m1 = admitFlexibleTurn(world.store, { thread: T1, starter: { name: "pat", generation: world.store.accountOf("pat")!.generation }, digest, level: "full", freshProof: false, provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: "m-1", holder: opened.sessions.holder, clock: () => L_NOW }); if (!m1.ok) throw new Error(m1.message);
    const unproven = { ...FLEXIBLE_PROVEN, claude: { ...FLEXIBLE_PROVEN.claude, full: { offered: false as const, why: "not proven here" } } };
    expect(await s.beginFlexibleThreadTurn(world.store, opened.sessions, { turn: m1.turn, message: "Fix the README", launcher, clock: () => L_NOW, proven: unproven as typeof FLEXIBLE_PROVEN })).toMatchObject({ ok: false });
    expect(proxies).toHaveLength(1); expect(launcher.open()).toBe(0); expect(await listening(proxies[0]!.port)).toBe(false); expect(flexibleTurn(world.store, m1.turn)?.status).toBe("withdrawn");
    const shown = fn.flexibleThreadNetwork(world.store, world.project); if ("ok" in shown) throw new Error("network");
    world.store.setProjectNetwork(world.project, { mode: "allowlist", hosts: ["added.example.com"], loopback: "proxy-only" }, "pat", L_NOW);
    const m2 = admitFlexibleTurn(world.store, { thread: T1, starter: { name: "pat", generation: world.store.accountOf("pat")!.generation }, digest, level: "full", freshProof: false, provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: "m-2", holder: opened.sessions.holder, clock: () => L_NOW }); if (!m2.ok) throw new Error(m2.message);
    expect(await s.beginFlexibleThreadTurn(world.store, opened.sessions, { turn: m2.turn, message: "Fix the README", launcher, clock: () => L_NOW, expectNetwork: fn.flexibleNetworkDigest(shown) })).toMatchObject({ ok: false, reason: "network-changed" });
    expect(asked).toHaveLength(1); expect(flexibleTurn(world.store, m2.turn)?.status).toBe("withdrawn");
  });

  test("real start path: limits, storage & setup-failed cleanup, double-post, billing, throw cleanup", async () => {
    const opened = s.openFlexibleSessions(world.store); if (!opened.ok) throw new Error(opened.message);
    const sessions = opened.sessions; sessionsOpen.push(sessions); standInSignIn(world.store, world.state, "pat");
    const KEY = "5".repeat(32), leftovers = () => ({ rows: world.store.handle.prepare("SELECT id, state FROM flexible_thread WHERE id <> ?").all(T1).map(r => ({ ...r })), folders: readdirSync(join(world.state, "threads")).filter(n => /^[0-9a-f]{32}$/.test(n) && n !== T1), refs: tgit(world.project, "for-each-ref", "--format=%(refname)", "refs/toolroll/threads/") });
    const start = (launcher: fn.FlexibleLauncher, over: Partial<Parameters<typeof s.startFlexibleThread>[2]> = {}) => s.startFlexibleThread(world.store, sessions, { repo: world.project, by: { name: "pat", generation: world.store.accountOf("pat")!.generation }, digest, message: "Fix the README", model: "claude-sonnet-4-5", billing: "subscription", startKey: KEY, launcher, clock: () => L_NOW, ...over });
    plantTerms({ liveThreads: 1 });
    expect(admitFlexibleTurn(world.store, { thread: T1, starter: { name: "pat", generation: world.store.accountOf("pat")!.generation }, digest, level: "full", freshProof: false, provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: "m-busy", holder: sessions.holder, clock: () => L_NOW }).ok).toBe(true);
    const { launcher: l1, asked: a1 } = counted();
    expect(await start(l1)).toMatchObject({ ok: false, reason: "cap-reached" }); expect(leftovers()).toEqual({ rows: [], folders: [], refs: "" });
    expect(world.store.handle.prepare("SELECT COUNT(*) AS n FROM flexible_thread_meta").get()?.["n"]).toBe(0); expect(a1).toEqual([]);
    plantTerms(); const { launcher: l2, asked: a2 } = counted(async () => { throw new Error("walk unfinished"); });
    expect(await start(l2)).toMatchObject({ ok: false, reason: "storage" }); expect(leftovers().rows.every(r => r["state"] === "removed")).toBe(true);
    expect(leftovers().folders).toEqual([]); expect(leftovers().refs).toBe(""); expect(a2).toEqual([]);
    expect(world.store.handle.prepare("SELECT status FROM thread_turn WHERE request_key = ?").all(`start:${KEY}`).map(r => r["status"])).toEqual(["withdrawn"]);
    expect(world.store.handle.prepare("SELECT title FROM flexible_thread_meta").all().map(r => r["title"])).toEqual(["Fix the README"]);
    let release: () => void = () => {}; const gate = new Promise<void>(open => { release = open; }), { launcher: l3 } = counted(async () => { await gate; throw new Error("walk unfinished"); });
    const first = start(l3, { startKey: "6".repeat(32) });
    await until(() => world.store.handle.prepare("SELECT COUNT(*) AS n FROM thread_turn WHERE request_key = ?").get(`start:${"6".repeat(32)}`)!["n"] === 1, "turn reservation", 2_000);
    expect(await start(l3, { startKey: "6".repeat(32) })).toMatchObject({ ok: false, reason: "start-in-progress" }); release(); expect((await first).ok).toBe(false);
    const { launcher: lSab } = counted(async () => { for (const n of readdirSync(join(world.state, "threads")).filter(one => /^[0-9a-f]{32}$/.test(one) && one !== T1)) { try { symlinkSync(world.dir, join(world.state, "threads", n, "cache", "provider")); } catch {} } return STORAGE; });
    expect(await start(lSab, { startKey: "9".repeat(32) })).toMatchObject({ ok: false, reason: "setup-failed" });
    const sabTurns = world.store.handle.prepare("SELECT status, started_at FROM thread_turn WHERE request_key = ?").all(`start:${"9".repeat(32)}`).map(r => ({ ...r }));
    expect(sabTurns).toHaveLength(1); expect(sabTurns[0]!["started_at"]).not.toBeNull();
    expect(leftovers().rows.every(r => r["state"] === "removed")).toBe(true); expect(leftovers().folders).toEqual([]); expect(leftovers().refs).toBe("");
    expect((await start(lSab, { startKey: "9".repeat(32) })).ok).toBe(false); expect(leftovers().rows.filter(r => r["state"] !== "removed")).toEqual([]);
    const { launcher: l4, asked: a4 } = counted(async () => { throw new Error("walk unfinished"); });
    expect(await start(l4, { billing: "api-key", startKey: "7".repeat(32) })).toMatchObject({ ok: false, reason: "billing-changed" });
    removeStandInSignIn(world.store, "pat"); expect(await start(l4, { startKey: "7".repeat(32) })).toMatchObject({ ok: false, reason: "no-sign-in" }); expect(a4).toEqual([]);
    standInSignIn(world.store, world.state, "pat"); const { launcher: l5, proxies: p5 } = counted();
    const exploding = new Proxy({}, { get: () => { throw new Error("the proven matrix couldn't be read"); } }) as typeof FLEXIBLE_PROVEN;
    await expect(start(l5, { proven: exploding, startKey: "8".repeat(32) })).rejects.toThrow("couldn't be read");
    expect(p5).toHaveLength(1); expect(l5.open()).toBe(0); expect(await listening(p5[0]!.port)).toBe(false);
  });

  test("opening admission gate and retry of failed proxy closes", async () => {
    plantTerms(); const T2 = tid(2);
    world.store.handle.prepare("INSERT INTO flexible_thread (id, repo, base_sha, keep_ref, folder, created_by, created_at, state) VALUES (?, ?, ?, ?, ?, 'pat', ?, 'preparing')").run(T2, world.project, world.second, `refs/toolroll/threads/${T2}/base`, join(world.state, "threads", T2), L_NOW.toISOString());
    const ask = (key: string, opening?: boolean) => admitFlexibleTurn(world.store, { thread: T2, starter: { name: "pat", generation: world.store.accountOf("pat")!.generation }, digest, level: "full", freshProof: false, provider: "claude", model: "claude-sonnet-4-5", billing: "subscription", requestKey: key, holder: "h1", clock: () => L_NOW, ...(opening === undefined ? {} : { opening }) });
    expect(ask("m-a")).toMatchObject({ ok: false, reason: "thread-not-ready" }); expect(ask("m-b", true)).toMatchObject({ ok: true }); expect(ask("m-c", true)).toMatchObject({ ok: false, reason: "thread-not-ready" });
    let fails = 1, closed = 0; const made = fn.createFlexibleLauncher(world.store, { storage: async () => STORAGE, startProxy: async () => fakeProxy((() => { if (fails-- > 0) throw new Error("busy"); closed++; return Promise.resolve(); }) as () => Promise<void>) });
    if (!("prepare" in made)) throw new Error(made.message);
    const prep1 = await made.prepare({ id: T1, repo: world.project }); if (!prep1.ok) throw new Error(prep1.message);
    await expect(Promise.resolve(prep1.network.close())).rejects.toThrow("busy"); expect(made.open()).toBe(1); await prep1.network.close(); expect(made.open()).toBe(0); expect(closed).toBe(1);
    let fails2 = 1, closed2 = 0, letStart: () => void = () => {}; const started = new Promise<void>(go => { letStart = go; });
    const made2 = fn.createFlexibleLauncher(world.store, { storage: async () => STORAGE, startProxy: async () => { await started; return fakeProxy(async () => { if (fails2-- > 0) throw new Error("busy"); closed2++; }); } });
    if (!("prepare" in made2)) throw new Error(made2.message);
    const preparing = made2.prepare({ id: T1, repo: world.project }); await made2.close(); letStart();
    expect(await preparing).toMatchObject({ ok: false, reason: "no-network" }); expect(made2.open()).toBe(1); await made2.close(); expect(made2.open()).toBe(0); expect(closed2).toBe(1);
    let fails3 = 1, closed3 = 0; const made3 = fn.createFlexibleLauncher(world.store, { storage: async () => STORAGE, startProxy: async () => fakeProxy(async () => { if (fails3-- > 0) throw new Error("busy"); closed3++; }) });
    if (!("prepare" in made3)) throw new Error(made3.message);
    expect((await made3.prepare({ id: T1, repo: world.project })).ok).toBe(true);
    await expect(made3.close()).rejects.toThrow("couldn't be closed yet"); expect(made3.open()).toBe(1); await made3.close(); expect(made3.open()).toBe(0); expect(closed3).toBe(1);
  });
});
