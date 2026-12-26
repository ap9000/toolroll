/**
 * Guard paths, launch gates and coding permission profiles for `agent-thread`.
 */
import { tempEnv } from "../temp-env.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { ACP_AGENTS, type AcpProviderId } from "../acp-agents.js";
import { buildCacheEnv, codexFenceConfig, ExactFileChanged, FENCE_POLICY_CURRENT, fenceFor, grantFolder, linuxFenceAvailable, macosFenceAvailable, plainAgentEnv, runFolders, taskBoundary, trustedWorktreeBinding, type FenceGrants, type LaunchFence } from "../agent-fence.js";
import { NETWORK_POLICY_VERSION, type EgressProxy, type NetworkProfile } from "../egress.js";
import { confined, ContainmentRefusal } from "../exec.js";
import { drainPipesAfterExit } from "../pipes-after-exit.js";
import { withoutLeadTokenEnv } from "../names.js";
import { identityEnv, projectGitIdentity, THREAD_IDENTITY, type GitIdentity } from "../git-identity.js";
import { processMayBeAlive } from "../process-liveness.js";
import { GUARD_REFUSAL, type GuardPaths } from "../toolroll-guard.js";
import { launchStorage, storageRefusalOf, type ProtectedStorage } from "../protected-storage.js";
import { skillsGrant, type SkillsManifest } from "../skills-manifest.js";
import type { Store } from "../store.js";
import { type ToolLaunchArgs } from "../project-tools.js";
import { recordedCommonDir } from "../teardown-git.js";
import { poolRootOf } from "../worktree.js";
import { defaultCustodyIO, holdLaunch, recordGateShut, recordLive, recordNeverStarted, recordSpawning, reserveLaunchOpen, settleLaunch, startIdentityOf, unsettledLaunch, type CustodyIO, type FlexibleLaunchMeta, type SettleResult } from "./custody.js";
import { FLEXIBLE_THREAD_ID, flexibleProjectKnown, flexibleThread, flexibleThreadPaths, inside, ownFolder, ownObjects, protectedEntry, real, refuseThread as refuse, stateFolderOf, TOP_PROTECTED, withThreadLock, type FlexibleThreadPaths, type FlexibleThreadRefusal, type FlexibleThreadRow } from "./git-workspace.js";
import { FLEXIBLE_UNAVAILABLE, flexibleAvailable, type FlexibleClock } from "./guards.js";

const msgOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const poolRootsOf = (store: Pick<Store, "listWorktrees">, extra: string[]) => [...extra, ...store.listWorktrees().map(r => poolRootOf(r.path, r.repo))];
async function resolveProtectedStorage(store: Store, databaseFile: string, homeDir?: string): Promise<{ ok: true; storage: ProtectedStorage } | { ok: false; message: string | null }> {
  try {
    const opts = { sandboxEnforced: true, databaseFile, store };
    return { ok: true, storage: homeDir === undefined ? await launchStorage(homedir(), process.env, process.platform, undefined, undefined, opts) : await launchStorage(homeDir, process.env, process.platform, undefined, undefined, opts) };
  }
  catch (error) { return { ok: false, message: storageRefusalOf(error)?.message ?? null }; }
}
// Direct Chat Fence
export type DirectChatTurnFence = { launch: LaunchFence; temp: string; env: Record<string, string>; close: () => Promise<void> };
/** `tools`: the turn's project tools (chat-tools.ts), when it has a broker: its port and launch folder join the fence.
 * `home`: the chat's own provider folder (a Codex home, a Pi agent folder: direct-host.ts chatHomeOf), read and written as
 * its clone is; `model`: the model the turn runs, which decides Pi's hosts. */
export type DirectChatFenceInput = { stateRoot: string; repo: string; clone: string; gitDir: string; skills?: SkillsManifest | null; tools?: ToolLaunchArgs | null; home?: string | null; model?: string | null };
export type DirectChatFenceFn = (input: DirectChatFenceInput) => Promise<DirectChatTurnFence | { problem: string } | { unfenced: true }>;
/** An ACP chat turn's guard, made by the host. */
export type DirectChatAcpFencePlan = { launch: LaunchFence; temp: string; policy: NetworkProfile; socketRoots: string[] };
export type DirectChatAcpFenceFn = (input: DirectChatFenceInput & { provider: AcpProviderId }) => Promise<{ plan: DirectChatAcpFencePlan } | { problem: string }>;
/** The Direct Chat agents whose turns run as `toolroll internal chat-turn` (chat-turn.ts) inside their builders' fence. */
export type DirectChatCliProvider = "claude" | "codex" | "openrouter" | "pi" | "gemini";
/** Older callers can still report missing protection. */
export type DirectChatCliFenceFn = (input: DirectChatFenceInput & { provider: DirectChatCliProvider }) => Promise<{ plan: DirectChatAcpFencePlan } | { problem: string } | { unfenced: true }>;

/** Use only this chat’s clone, Git directory, private home and pinned skills inside Toolroll state. */
async function planDirectChatFence(store: Store, evidenceRoot: string | null, input: DirectChatFenceInput, provider: string): Promise<{ plan: DirectChatAcpFencePlan } | { problem: string } | { unfenced: true }> {
  const acp = Object.hasOwn(ACP_AGENTS, provider);
  if (!macosFenceAvailable() && !linuxFenceAvailable()) {
    if (process.platform === "win32" && !acp && provider !== "pi" && provider !== "openrouter" && store.unfencedAgentsAllowed()) return { unfenced: true };
    return { problem: GUARD_REFUSAL };
  }
  const databaseFile = store.databaseFile();
  if (!databaseFile || databaseFile === ":memory:") return { problem: "Toolroll couldn’t find its data folder, so the chat didn’t start." };
  let clone: string, gitDir: string, repo: string, home: string | null;
  try { clone = realpathSync(input.clone); gitDir = realpathSync(input.gitDir); repo = realpathSync(input.repo); home = input.home == null ? null : realpathSync(input.home); }
  catch { return { problem: GUARD_REFUSAL }; }
  if (repo !== input.repo || clone !== input.clone || gitDir !== input.gitDir || home !== (input.home ?? null)) return { problem: GUARD_REFUSAL };
  const storageRes = await resolveProtectedStorage(store, databaseFile);
  if (!storageRes.ok) return { problem: storageRes.message ?? "Toolroll couldn't finish checking other apps' data, so nothing was started." };
  const storage = storageRes.storage;
  const policy: NetworkProfile = { version: NETWORK_POLICY_VERSION, mode: "open", hosts: [], loopback: "any" };
  let temp: string | null = null;
  try {
    temp = realpathSync(mkdtempSync(join(tmpdir(), "so-net-")));
    const skills = skillsGrant({ root: join(input.stateRoot, "direct-chat", "skills"), manifest: input.skills ?? null });
    const made = fenceFor("build", {
      databaseFile, thread: true, primary: repo, worktree: clone, boundary: null, binding: null, runFolders: runFolders(temp), poolRoots: [], storage, policy: FENCE_POLICY_CURRENT, provider, evidenceRoot,
      exactFiles: skills.files, exactDigests: skills.digests, exactFolders: skills.folders,
    });
    if (made.fenceGrants.guard) {
      made.fenceGrants.guard.cloneGit = gitDir;
      made.fenceGrants.guard.settings = TOP_PROTECTED.map(({ name }) => join(clone, name));
      // Gemini has no private copy of its sign-in: it uses the person's own.
      if (provider === "gemini" && home === null) made.fenceGrants.guard.personal = true;
      made.fenceGrants.guard.session = [gitDir, ...(home === null ? [] : [home])];
      if (home !== null) made.fenceGrants.runFolders = { ...runFolders(temp), alsoOwn: [home] };
    }
    return { plan: { launch: made, temp, policy, socketRoots: [clone, temp] } };
  } catch (error) {
    if (temp !== null) { try { rmSync(temp, { recursive: true, force: true }); } catch {} }
    return { problem: `Toolroll couldn’t protect its files, so the chat didn’t start. ${msgOf(error)}` };
  }
}

export function withChatTools(grants: FenceGrants, tools: ToolLaunchArgs | null): FenceGrants {
  if (tools === null || tools.brokerPort === undefined || tools.privateDir === undefined) return grants;
  const own = realpathSync(tools.privateDir), folders = grants.runFolders ?? runFolders(null);
  return { ...grants, runFolders: { ...folders, alsoOwn: [...new Set([...folders.alsoOwn ?? [], own])] } };
}

export function directChatFence(store: Store, evidenceRoot: string | null = null): DirectChatFenceFn {
  return async input => {
    const planned = await planDirectChatFence(store, evidenceRoot, input, "claude");
    if (!("plan" in planned)) return planned;
    const { launch, temp } = planned.plan;
    return { launch: { ...launch, fenceGrants: withChatTools(launch.fenceGrants, input.tools ?? null) },
      temp, env: { ...tempEnv(temp), CLAUDE_CODE_TMPDIR: temp },
      async close() { rmSync(temp, { recursive: true, force: true }); } };
  };
}

/** A Claude, Codex, OpenRouter or Pi Direct Chat turn's fence (its builders' policy, in chat posture: Codex inside the OS
 * fence with its own sandbox off, as a Mac build runs it), with its own temporary directory. */
export function directChatCliFence(store: Store, evidenceRoot: string | null = null): DirectChatCliFenceFn {
  return input => planDirectChatFence(store, evidenceRoot, input, input.provider);
}

/** An ACP agent's Direct Chat turn fence (its builders' policy, in chat posture), with its own temporary directory. */
export function directChatAcpFence(store: Store, evidenceRoot: string | null = null): DirectChatAcpFenceFn {
  return async input => {
    const planned = await planDirectChatFence(store, evidenceRoot, input, input.provider);
    return "unfenced" in planned ? { problem: "Toolroll couldn’t protect its files, so the chat didn’t start." } : planned;
  };
}
// Flexible Launcher & Network Profile
export type FlexibleLaunchNetwork = { proxyPort?: number; token?: string; proxyEnv: Record<string, string>; close: () => void | Promise<void> };
export type FlexibleLauncherRefusal = { ok: false; reason: "not-available" | "network-changed" | "storage" | "no-network"; message: string };
const LAUNCHER_WORDS = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE,
  "network-changed": "Access changed. Review the new terms before starting.",
  "storage": "Toolroll couldn't finish checking other apps' data for links to keep out of the thread, so nothing was started.",
  "no-network": "This thread launcher has closed. Start again.",
} as const);
const refuseLauncher = (reason: FlexibleLauncherRefusal["reason"], message: string = LAUNCHER_WORDS[reason]): FlexibleLauncherRefusal => ({ ok: false, reason, message });
export type FlexibleLauncher = { prepare: (thread: { id: string; repo: string }, expect?: { network: string }) => Promise<{ ok: true; network: FlexibleLaunchNetwork; storage: ProtectedStorage } | FlexibleLauncherRefusal>; platform?: NodeJS.Platform; open: () => number; close: () => Promise<void> };
export type FlexibleLauncherSeams = { startProxy?: (options: { hosts: readonly string[]; open?: true }) => Promise<EgressProxy>; storage?: () => Promise<ProtectedStorage>; platform?: NodeJS.Platform };

export function flexibleThreadNetwork(_store: Pick<Store, "projectNetwork">, _repo: string): NetworkProfile | FlexibleLauncherRefusal {
  return { version: NETWORK_POLICY_VERSION, mode: "open", hosts: [], loopback: "any" };
}
export const flexibleNetworkDigest = (network: NetworkProfile): string =>
  createHash("sha256").update(`standing-orders:flexible-network:${JSON.stringify({ mode: network.mode, hosts: network.hosts, loopback: network.loopback })}`, "utf8").digest("hex").slice(0, 32);

export function createFlexibleLauncher(store: Pick<Store, "projectNetwork" | "installationFact">, seams: FlexibleLauncherSeams = {}): FlexibleLauncher | FlexibleLauncherRefusal {
  const storageNow = seams.storage ?? (() => launchStorage(homedir(), process.env, process.platform, undefined, undefined, {
    sandboxEnforced: macosFenceAvailable() || linuxFenceAvailable(), store,
  }));
  let closed = false;
  return {
    ...(seams.platform === undefined ? {} : { platform: seams.platform }),
    open: () => 0,
    async prepare(thread, expect) {
      if (closed) return refuseLauncher("no-network");
      const network = flexibleThreadNetwork(store, thread.repo);
      if ("ok" in network) return network;
      if (expect !== undefined && flexibleNetworkDigest(network) !== expect.network) return refuseLauncher("network-changed");
      let storage: ProtectedStorage;
      try { storage = await storageNow(); } catch (error) { return refuseLauncher("storage", storageRefusalOf(error)?.message ?? LAUNCHER_WORDS.storage); }
      if (closed) return refuseLauncher("no-network");
      return { ok: true, storage, network: { proxyEnv: {}, close() {} } };
    },
    async close() {
      closed = true;
    },
  };
}

// Thread Fence, Env, Containment Probe & Spawn
export type FlexibleThreadLaunchInput = { id: string; network: { proxyPort?: number; token?: string; relayPort?: number }; storage: ProtectedStorage };
function folderChanged(paths: FlexibleThreadPaths, recorded: string, objects: string): string | null {
  if (recorded !== paths.folder) return "its record names another folder";
  for (const folder of [paths.root, paths.folder]) if (!ownFolder(folder)) return `${basename(folder)} isn't a private folder of yours`;
  for (const folder of [paths.repo, paths.tmp, paths.cache, paths.home]) if (grantFolder(folder, false) !== folder) return `its ${basename(folder)} folder isn't a real folder`;
  const gitdir = join(paths.repo, ".git");
  try {
    const held = lstatSync(gitdir), named = lstatSync(join(gitdir, "objects", "info", "alternates"));
    if (!held.isDirectory() || held.isSymbolicLink() || existsSync(join(gitdir, "commondir"))) return "its repository isn't a plain one";
    if (!named.isFile() || named.isSymbolicLink() || readFileSync(join(gitdir, "objects", "info", "alternates"), "utf8") !== `${objects}\n`) return "its alternates changed";
  } catch { return "its repository can't be read"; }
  for (const { name, dir } of TOP_PROTECTED) if (protectedEntry(paths.repo, name, dir) !== "ok") return `its ${name} isn't the one Toolroll held`;
  return null;
}
export function flexibleThreadFence(store: Store, input: FlexibleThreadLaunchInput): { ok: true; launch: LaunchFence; paths: FlexibleThreadPaths; thread: FlexibleThreadRow } | FlexibleThreadRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  const { relayPort } = input.network;
  if (relayPort !== undefined && (!Number.isSafeInteger(relayPort) || relayPort < 1 || relayPort > 65_535)) return refuse("network-required");
  const databaseFile = store.databaseFile(), state = stateFolderOf(store); if (state === null || databaseFile === null) return refuse("no-state-folder");
  const thread = flexibleThread(store, input.id); if (thread === null) return refuse("thread-unknown");
  if (thread.state !== "ready") return refuse("thread-not-ready");
  if (!flexibleProjectKnown(store, thread.repo)) return refuse("not-a-project");
  let project: string, objects: string;
  try { project = realpathSync(thread.repo); const common = recordedCommonDir(project); if (!ownObjects(join(common, "objects"))) throw new Error("objects"); objects = realpathSync(join(common, "objects")); }
  catch { return refuse("repository-unusable"); }
  const paths = flexibleThreadPaths(state, thread.id), changed = folderChanged(paths, thread.folder, objects);
  if (changed !== null) return refuse("thread-folder-changed", changed);
  if (inside(project, paths.folder) || inside(paths.folder, project) || project === paths.folder) return refuse("repository-unusable");
  const launch = fenceFor("build", {
    databaseFile, thread: true, primary: project, worktree: paths.repo, storage: input.storage, boundary: null,
    binding: null, runFolders: runFolders(null), poolRoots: [],
  });
  if (!launch.fenceGrants.guard) return refuse("containment", GUARD_REFUSAL);
  launch.fenceGrants.guard.session = [paths.tmp, paths.cache, paths.home];
  launch.fenceGrants.guard.objects = objects;
  launch.fenceGrants.guard.cloneGit = join(paths.repo, ".git");
  const settings = join(paths.home, "settings.json");
  // Linux can only hold a file that exists. Without one here, a turn could leave its own for the next.
  if (process.platform === "linux") {
    try { writeFileSync(settings, "{}\n", { flag: "wx", mode: 0o600 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") return refuse("containment", GUARD_REFUSAL); }
  }
  launch.fenceGrants.guard.settings = [settings, ...TOP_PROTECTED.map(({ name }) => join(paths.repo, name))];
  return { ok: true, launch, paths, thread };
}
export const flexibleThreadEnv = (paths: FlexibleThreadPaths, proxy: Record<string, string>, base: Readonly<Record<string, string | undefined>> = process.env, identity: GitIdentity = THREAD_IDENTITY): Record<string, string> => ({
  ...plainAgentEnv(base), HOME: real(homedir()), ...tempEnv(paths.tmp), ...buildCacheEnv(paths.cache), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...proxy, ...identityEnv(identity),
});
const outerEnv = (env: Record<string, string>, platform: NodeJS.Platform) => (platform === "linux" ? { ...env, TMPDIR: tmpdir() } : env);
function checkConfinement(launch: LaunchFence, paths: FlexibleThreadPaths, args: readonly string[], platform: NodeJS.Platform): { spawned: { file: string; args: string[]; env: Record<string, string> } } | { problem: string } {
  if (!launch.fenceGrants.guard || platform !== process.platform || !(macosFenceAvailable() || linuxFenceAvailable())) return { problem: GUARD_REFUSAL };
  return { spawned: confined("/bin/sh", args, { guard: launch.fenceGrants.guard, confinement: "required", cwd: paths.repo, temp: paths.tmp }) };
}
async function probeContainment(launch: LaunchFence, paths: FlexibleThreadPaths, env: Record<string, string>, platform: NodeJS.Platform): Promise<string | null> {
  const token = randomBytes(16).toString("hex"), readable = join(paths.root, `.probe-${token}`), writable = join(paths.root, `.probe-${token}-written`);
  writeFileSync(readable, token, { mode: 0o600, flag: "wx" });
  try {
    let res; try { res = checkConfinement(launch, paths, ["-c", '(: > "$1") 2>/dev/null; cat "$2" 2>/dev/null; echo; echo probe-ran', "probe", writable, readable], platform); } catch (error) { return error instanceof ContainmentRefusal ? error.message : "Toolroll couldn’t protect its files"; }
    if ("problem" in res) return res.problem;
    const ran = await new Promise<{ code: number | null; stdout: string }>(done => {
      const child = spawn(res.spawned.file, res.spawned.args, { cwd: paths.repo, env: withoutLeadTokenEnv({ ...outerEnv(env, platform), ...res.spawned.env }), stdio: ["ignore", "pipe", "ignore"] }); let stdout = "";
      // Killed at 20 s; settled shortly after even if "close" never comes, and held pipes closed after exit: this runs
      // under the thread's lock, so a probe that never settled would freeze the thread.
      const timer = setTimeout(() => { child.kill("SIGKILL"); const last = setTimeout(() => done({ code: null, stdout }), 2_000); last.unref?.(); }, 20_000);
      drainPipesAfterExit(child);
      child.stdout.on("data", c => { if (stdout.length < 4096) stdout += String(c); });
      child.on("error", () => { clearTimeout(timer); done({ code: null, stdout }); }); child.on("close", code => { clearTimeout(timer); done({ code, stdout }); });
    });
    if (existsSync(writable) || ran.stdout.includes(token)) return "the test could reach Toolroll’s data";
    return ran.code !== 0 || ran.stdout.trim() !== "probe-ran" ? "Toolroll couldn’t check file protection" : null;
  } finally { rmSync(readable, { force: true }); rmSync(writable, { force: true }); }
}
export const FLEXIBLE_START_GATE = 'IFS= read -r gate || exit 125; [ "$gate" = start ] || exit 125; exec "$@"';
export const flexibleFenceDigest = (launch: LaunchFence): string => createHash("sha256").update(`standing-orders:flexible-fence:${JSON.stringify({ fence: launch.fence, grants: launch.fenceGrants })}`, "utf8").digest("hex").slice(0, 32);
function killPendingChild(child: ChildProcess): void {
  try { child.stdin?.destroy(); } catch {}
  const pid = child.pid;
  if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1 || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} }
}
export type FlexibleThreadSpawnSeams = { afterSpawn?: (pid: number) => void; io?: CustodyIO };
export type FlexibleThreadSpawnInput = FlexibleThreadLaunchInput & { proxyEnv: Record<string, string>; launch: FlexibleLaunchMeta; agentEnv?: Record<string, string>; beforeOpen: () => string | null; agentEnvFor?: (launchId: string) => Record<string, string> };
export type FlexibleThreadSpawned = { ok: true; pid: number; launchId: string; launch: LaunchFence; fenceDigest: string; child: ChildProcess };
export async function flexibleThreadSpawn(store: Store, input: FlexibleThreadSpawnInput, file: string, args: readonly string[], platform: NodeJS.Platform = process.platform, seams: FlexibleThreadSpawnSeams = {}): Promise<FlexibleThreadSpawned | FlexibleThreadRefusal> {
  if (!flexibleAvailable(store)) return refuse("not-available");
  if (!FLEXIBLE_THREAD_ID.test(input.id)) return refuse("thread-unknown");
  return withThreadLock(input.id, () => spawnLocked(store, input, file, args, platform, seams));
}

async function spawnLocked(store: Store, input: FlexibleThreadSpawnInput, file: string, args: readonly string[], platform: NodeJS.Platform, seams: FlexibleThreadSpawnSeams): Promise<FlexibleThreadSpawned | FlexibleThreadRefusal> {
  const fenced = flexibleThreadFence(store, input);
  if (!fenced.ok) return fenced;
  const { launch, paths } = fenced;
  let project: string;
  try { project = realpathSync(fenced.thread.repo); } catch { return refuse("repository-unusable"); }
  const identity = await projectGitIdentity(project, THREAD_IDENTITY);
  if (!identity.ok) return refuse("repository-unusable", identity.why);
  const base = flexibleThreadEnv(paths, input.proxyEnv, process.env, identity.identity);
  const env = { ...Object.fromEntries(Object.entries(input.agentEnv ?? {}).filter(([k]) => !(k in base))), ...base };
  const probed = await probeContainment(launch, paths, env, platform);
  if (probed !== null) return refuse("containment", probed);
  const again = flexibleThreadFence(store, input);
  if (!again.ok) return again;
  if (JSON.stringify(again.thread) !== JSON.stringify(fenced.thread)) return refuse("thread-not-ready", "it changed while Toolroll checked file protection");
  if (unsettledLaunch(store, input.id) !== null || (again.thread.livePid !== null && processMayBeAlive(again.thread.livePid, true))) return refuse("thread-running");
  let res;
  try { res = checkConfinement(launch, paths, ["-c", FLEXIBLE_START_GATE, "toolroll-start-gate", file, ...args], platform); }
  catch (error) { return refuse("containment", error instanceof Error ? error.message : undefined); }
  if ("problem" in res) return refuse("containment", res.problem);
  const io = seams.io ?? defaultCustodyIO(), fenceDigest = flexibleFenceDigest(launch);
  const record = recordSpawning(store, { thread: input.id, meta: input.launch, fenceDigest, bootId: io.bootId() });
  let launchEnv: Record<string, string>;
  try { launchEnv = Object.fromEntries(Object.entries(input.agentEnvFor?.(record.id) ?? {}).filter(([k]) => !(k in env))); }
  catch (error) { recordNeverStarted(store, record.id, `the agent's launch couldn't be prepared: ${msgOf(error)}`); return refuse("setup-failed", "the agent's launch couldn't be prepared"); }
  let child: ChildProcess;
  try { child = spawn(res.spawned.file, res.spawned.args, { cwd: paths.repo, env: withoutLeadTokenEnv({ ...outerEnv({ ...launchEnv, ...env }, platform), ...res.spawned.env }), stdio: ["pipe", "pipe", "pipe"], detached: true }); }
  catch (error) { recordNeverStarted(store, record.id, `the agent couldn't be started: ${msgOf(error)}`); return refuse("containment", "the agent couldn't be started"); }
  child.on("error", () => {}); child.stdin?.on("error", () => {});
  const pid = child.pid;
  try {
    if (pid === undefined || !Number.isSafeInteger(pid) || pid <= 1) throw new Error("the agent's process didn't start");
    seams.afterSpawn?.(pid);
    const start = startIdentityOf(pid, io);
    if (start === null) throw new Error("the agent's process couldn't be identified");
    recordLive(store, { launch: record.id, thread: input.id, pid, start });
    holdLaunch(record.id, child);
  } catch (error) {
    killPendingChild(child);
    try { recordNeverStarted(store, record.id, `stopped before it ran: ${msgOf(error)}`); } catch { /* left spawning */ }
    return refuse("containment", "the agent's process couldn't be registered, so it was stopped before it ran");
  }
  let shut: string | null;
  try {
    if (typeof input.beforeOpen !== "function") throw new Error("the start has no last re-check");
    shut = reserveLaunchOpen(store, { launch: record.id, thread: input.id, turn: input.launch.turn, check: input.beforeOpen });
  } catch (error) { shut = error instanceof Error ? error.message : "the start couldn't be re-checked"; }
  if (shut !== null) {
    killPendingChild(child);
    recordGateShut(store, { launch: record.id, thread: input.id, pid: pid!, detail: `stopped before it ran: ${shut}` });
    return refuse("thread-not-ready", shut);
  }
  child.stdin!.write("start\n");
  return { ok: true, pid: pid!, launchId: record.id, launch, fenceDigest, child };
}

export async function stopFlexibleThreadAgent(
  store: Store, input: { id: string; reason: string; clock?: FlexibleClock; io?: CustodyIO; keepTurn?: string; holderGone?: boolean; expect?: { launch: string; holder: string } },
): Promise<SettleResult | FlexibleThreadRefusal> {
  if (!FLEXIBLE_THREAD_ID.test(input.id)) return refuse("thread-unknown");
  return withThreadLock(input.id, async () => {
    const state = stateFolderOf(store);
    if (state === null) return refuse("no-state-folder");
    const thread = flexibleThread(store, input.id);
    if (thread === null) return refuse("thread-unknown");
    return settleLaunch(store, {
      thread: thread.id, folder: flexibleThreadPaths(state, thread.id).folder, reason: input.reason, stop: true,
      ...(input.clock === undefined ? {} : { clock: input.clock }), ...(input.io === undefined ? {} : { io: input.io }),
      ...(input.keepTurn === undefined ? {} : { keepTurn: input.keepTurn }), ...(input.holderGone === true ? { holderGone: true } : {}),
      ...(input.expect === undefined ? {} : { expect: input.expect }),
    });
  });
}

export function flexibleThreadCodexProfile(store: Store, input: FlexibleThreadLaunchInput): FlexibleThreadRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  void store; void input;
  return refuse("codex-unsupported");
}

// ---------------------------------------------------------------------------
// Coding Session Permissions & Skills Manifest
// ---------------------------------------------------------------------------
export type CodingPermissions = { config: Record<string, unknown>; guard?: GuardPaths } | { sandbox: "workspace-write" } | { problem: string };

export const codingSessionPermissions = (store: Pick<Store, "databaseFile" | "listWorktrees" | "projectSandbox" | "installationFact">, worktreeRoot: string, evidenceRoot: string | null = null) =>
  async (input: { repo: string; worktree: string; skills?: SkillsManifest | null }): Promise<CodingPermissions> => {
    const databaseFile = store.databaseFile();
    if (!databaseFile || databaseFile === ":memory:") return { problem: "The coding session has no state folder to fence, so it was not started." };
    try {
      const poolRoots = poolRootsOf(store, [join(dirname(databaseFile), "worktrees"), worktreeRoot]);
      const binding = trustedWorktreeBinding(input.repo, input.worktree, poolRoots), storage = await launchStorage(homedir(), process.env, process.platform, undefined, undefined, {
        sandboxEnforced: macosFenceAvailable() || linuxFenceAvailable(),
        databaseFile, store,
      });
      const boundary = taskBoundary({ worktree: input.worktree, provider: "codex", binding, policy: FENCE_POLICY_CURRENT, storage });
      const skills = skillsGrant({ root: join(dirname(databaseFile), "coding-context"), manifest: input.skills ?? null });
      if (skills.problem !== null) return { problem: `${skills.problem}, so the session was not started.` };
      const launch = fenceFor("build", { databaseFile, thread: true, worktree: input.worktree, provider: "codex", boundary, binding, runFolders: runFolders(null), poolRoots, evidenceRoot, extra: skills.deny, policy: FENCE_POLICY_CURRENT, storage, exactFiles: skills.files, exactDigests: skills.digests, exactFolders: skills.folders });
      return { config: process.platform !== "win32" ? { sandbox_mode: "danger-full-access" } : codexFenceConfig(launch.fence, false, launch.fenceGrants),
        ...(process.platform === "win32" ? {} : { // It signs in with the person's own Codex folder, not a copy.
          guard: { ...launch.fenceGrants.guard!, personal: true } }) };
    } catch (error) {
      return { problem: storageRefusalOf(error)?.message ?? (error instanceof ExactFileChanged ? error.message : "The session's worktree couldn't be bound to its project, so the session was not started.") };
    }
  };

export function codingSkillsManifest(context: { metadata?: { directory: string | null; files: readonly { path: string; sha256: string }[] } } | null | undefined): SkillsManifest | null {
  const m = context?.metadata;
  if (!m || m.directory === null || m.files.length === 0) return null;
  const dir = m.directory, folders = new Set([dir]);
  const files = m.files.map(f => {
    const path = join(dir, ...f.path.split("/"));
    for (let at = dirname(path); at.startsWith(dir + sep); at = dirname(at)) folders.add(at);
    return { path, sha256: f.sha256 };
  });
  return { directory: dir, files, folders: [...folders].sort() };
}
