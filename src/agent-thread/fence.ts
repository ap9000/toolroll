/**
 * Unified sandbox fences, launch gates, egress launcher, and coding permission/skill profiles for `agent-thread`.
 */
import { tempEnv } from "../temp-env.js";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import { ACP_AGENTS, ACP_PROVIDER_IDS, type AcpProviderId } from "../acp-agents.js";
import { buildCacheEnv, codexFenceConfig, ExactFileChanged, FENCE_POLICY_CURRENT, fenceFor, grantFolder, linuxFenceAvailable, macosFenceAvailable, plainAgentEnv, runFolders, srtTermsOf, taskBoundary, trustedWorktreeBinding, writeAllowlist, type FenceGrants, type LaunchFence, type TaskBoundary } from "../agent-fence.js";
import { localServicesRefusal, NETWORK_POLICY_VERSION, proxyEnv, REGISTRY_HOSTS, repositoryEcosystems, resolveNetwork, startEgressProxy, type EgressProxy, type NetworkProfile } from "../egress.js";
import { confined, ContainmentRefusal } from "../exec.js";
import { drainPipesAfterExit } from "../pipes-after-exit.js";
import { withoutLeadTokenEnv } from "../names.js";
import { identityEnv, projectGitIdentity, THREAD_IDENTITY, type GitIdentity } from "../git-identity.js";
import { processMayBeAlive } from "../process-liveness.js";
import { readDenyPath } from "../project-sandbox.js";
import { prepareProtectedStorage, storageRefusalOf, type ProtectedStorage } from "../protected-storage.js";
import { SANDBOX_LAUNCH_SPEC, SEATBELT_NO_KEYCHAIN, type SandboxLaunchSpec } from "../sandbox-runtime.js";
import { skillsGrant, type SkillsManifest } from "../skills-manifest.js";
import type { Store } from "../store.js";
import { relayToolAddresses, type ToolLaunchArgs } from "../project-tools.js";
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
    return { ok: true, storage: homeDir === undefined ? await prepareProtectedStorage(homedir(), process.env, process.platform, undefined, undefined, opts) : await prepareProtectedStorage(homeDir, process.env, process.platform, undefined, undefined, opts) };
  }
  catch (error) { return { ok: false, message: storageRefusalOf(error)?.message ?? null }; }
}
function makeRetryableCloser(proxy: EgressProxy, onClosed?: () => void): () => Promise<void> {
  let closing: Promise<void> | null = null;
  return () => closing ??= (async () => { await proxy.close(); })().then(
    () => { onClosed?.(); },
    (error: unknown) => { closing = null; throw error; },
  );
}

// Direct Chat Fence
export type DirectChatTurnFence = { launch: LaunchFence; temp: string; env: Record<string, string>; close: () => Promise<void> };
/** `tools`: the turn's project tools (chat-tools.ts), when it has a broker: its port and launch folder join the fence.
 * `home`: the chat's own provider folder (a Codex home, a Pi agent folder: direct-host.ts chatHomeOf), read and written as
 * its clone is; `model`: the model the turn runs, which decides Pi's hosts. */
export type DirectChatFenceInput = { stateRoot: string; repo: string; clone: string; gitDir: string; skills?: SkillsManifest | null; tools?: ToolLaunchArgs | null; home?: string | null; model?: string | null };
export type DirectChatFenceFn = (input: DirectChatFenceInput) => Promise<DirectChatTurnFence | { problem: string } | { unfenced: true }>;
/** An ACP chat turn's fence, made by the host, less its network: the turn (acp-turn.ts) starts the proxy it owns. */
export type DirectChatAcpFencePlan = { launch: LaunchFence; temp: string; policy: NetworkProfile; socketRoots: string[] };
export type DirectChatAcpFenceFn = (input: DirectChatFenceInput & { provider: AcpProviderId }) => Promise<{ plan: DirectChatAcpFencePlan } | { problem: string }>;
/** The Direct Chat agents whose turns run as `toolroll internal chat-turn` (chat-turn.ts) inside their builders' fence. */
export type DirectChatCliProvider = "claude" | "codex" | "openrouter" | "pi";
/** A Claude, Codex, OpenRouter or Pi chat turn's fence plan, less its network (the turn starts the proxy it owns);
 * `unfenced` only where no OS fence exists here and an instance operator allowed unconfined agents (never for Pi or OpenRouter). */
export type DirectChatCliFenceFn = (input: DirectChatFenceInput & { provider: DirectChatCliProvider }) => Promise<{ plan: DirectChatAcpFencePlan } | { problem: string } | { unfenced: true }>;

/**
 * One Direct Chat turn's fence, for the agent that runs it, as a builder of that agent is fenced (invoke.ts runFence):
 * its task boundary and write allowlist (its own known data folders, nothing of its configuration), its provider's
 * hosts and the project's network, and this chat's clone and Git folder read and written back inside the denied
 * state folder. The temp folder it names is made here; whoever owns the turn removes it.
 */
async function planDirectChatFence(store: Store, evidenceRoot: string | null, input: DirectChatFenceInput, provider: string): Promise<{ plan: DirectChatAcpFencePlan } | { problem: string } | { unfenced: true }> {
  const acp = Object.hasOwn(ACP_AGENTS, provider);
  // ACP agents and Pi run commands without asking; OpenRouter holds a key. Each requires the OS fence, whatever else is allowed here.
  if (!macosFenceAvailable() && !linuxFenceAvailable()) return !acp && provider !== "pi" && provider !== "openrouter" && store.unfencedAgentsAllowed() ? { unfenced: true } : { problem: "This computer can't confine the chat's agent (no macOS sandbox, no working bubblewrap), so nothing was started." };
  const databaseFile = store.databaseFile();
  if (!databaseFile || databaseFile === ":memory:") return { problem: "Direct Chat has no state folder to fence, so nothing was started." };
  let clone: string, gitDir: string, repo: string, home: string | null;
  try { clone = realpathSync(input.clone); gitDir = realpathSync(input.gitDir); repo = realpathSync(input.repo); home = input.home == null ? null : realpathSync(input.home); }
  catch { return { problem: "The chat's workspace couldn't be found, so nothing was started." }; }
  const storageRes = await resolveProtectedStorage(store, databaseFile);
  if (!storageRes.ok) return { problem: storageRes.message ?? "Toolroll couldn't finish checking other apps' data, so nothing was started." };
  const storage = storageRes.storage, chats = real(join(input.stateRoot, "direct-chat")), policy = resolveNetwork(provider, store.projectNetwork(input.repo), repositoryEcosystems(input.repo), input.model ?? null);
  // An agent that needs this Mac's local services runs only where the project's network admits them, never widened.
  const local = acp && macosFenceAvailable() ? localServicesRefusal(provider, policy.mode === "open" ? { mode: "open" } : { mode: "allowlist", loopback: policy.loopback }, "darwin") : null;
  if (local !== null) return { problem: local };
  let temp: string | null = null;
  try {
    temp = realpathSync(mkdtempSync(join(tmpdir(), "so-net-")));
    const userHome = homedir(), poolRoots = poolRootsOf(store, [join(dirname(databaseFile), "worktrees")]), boundary = taskBoundary({ worktree: clone, provider, binding: null, policy: FENCE_POLICY_CURRENT, storage }), allowed = writeAllowlist({ provider, home: userHome, worktree: clone, binding: null, launchFolder: temp, cache: null }), skills = skillsGrant({ root: join(input.stateRoot, "direct-chat", "skills"), manifest: input.skills ?? null });
    const made = fenceFor("build", {
      databaseFile, worktree: clone, boundary, binding: null, runFolders: runFolders(temp), poolRoots, storage, policy: FENCE_POLICY_CURRENT, provider, evidenceRoot,
      extra: [repo, ...allowed.deny, ...skills.deny], exactFiles: skills.files, exactDigests: skills.digests, exactFolders: skills.folders, readDeny: store.projectSandbox(input.repo).readDeny.map(one => readDenyPath(one, userHome)),
      writes: { writes: { subpaths: [...allowed.writes.subpaths, gitDir, ...(home === null ? [] : [home])], prefixes: allowed.writes.prefixes }, readOnly: [...allowed.readOnly, ...["config", "hooks", "info"].map(n => join(gitDir, n))] },
    });
    // Gemini's agent and Codex check TLS through trustd on a Mac (measured for their builds, invoke.ts).
    const trustd = (provider === "antigravity" || provider === "codex" || provider === "openrouter") && process.platform === "darwin" ? { machLookup: [...new Set([...made.fenceGrants.machLookup ?? [], "com.apple.trustd.agent"])] } : {};
    // The chat's own provider folder is given back inside the denied Direct Chat folder as its clone is: another chat's
    // stays denied with the rest of it.
    const own = home === null ? [] : [home];
    return { plan: { launch: { ...made, fenceGrants: { ...made.fenceGrants, ...trustd, readDenyOnly: [...made.fenceGrants.readDenyOnly ?? [], chats], readable: [...made.fenceGrants.readable, clone, gitDir, ...own, ...skills.files], exactFiles: [...made.fenceGrants.exactFiles ?? [], clone, gitDir, ...own, ...skills.files] } }, temp, policy, socketRoots: [clone, temp] } };
  } catch (error) {
    if (temp !== null) { try { rmSync(temp, { recursive: true, force: true }); } catch {} }
    return { problem: `The chat's fence couldn't be made, so nothing was started: ${msgOf(error)}` };
  }
}

/**
 * A chat turn's fence with its project tools (docs/every-agent-plan.md step 4), as a build's is (invoke.ts): the broker's
 * one port beside the proxy and nothing else of this computer's local services, and the turn's tool launch folder read
 * as its own (Claude's server list, the launcher's files: each names the broker and the turn's token, never a tool's
 * secret). On Linux the broker rides the sandbox's second relay, and the turn's tool addresses are moved there. A turn
 * with no broker gets its fence unchanged.
 */
export function withChatTools(grants: FenceGrants, tools: ToolLaunchArgs | null): FenceGrants {
  if (tools === null || tools.brokerPort === undefined || tools.privateDir === undefined) return grants;
  const port = tools.brokerPort, own = realpathSync(tools.privateDir), folders = grants.runFolders ?? runFolders(null);
  if (!macosFenceAvailable() && linuxFenceAvailable()) relayToolAddresses(tools, `http://127.0.0.1:${port}/`, "http://127.0.0.1:1080/");
  const network = grants.network?.mode === "allowlist" ? { ...grants.network, brokerPorts: [port] } : grants.network;
  return { ...grants, runFolders: { ...folders, alsoOwn: [...new Set([...folders.alsoOwn ?? [], own])] }, ...(network === undefined ? {} : { network }) };
}

/** Claude's Direct Chat turn fence, with its network proxy held by the host (closed when the turn settles). */
export function directChatFence(store: Store, evidenceRoot: string | null = null): DirectChatFenceFn {
  return async input => {
    const planned = await planDirectChatFence(store, evidenceRoot, input, "claude");
    if (!("plan" in planned)) return planned;
    const { launch, temp, policy, socketRoots } = planned.plan;
    let proxy: EgressProxy;
    try { proxy = await startEgressProxy(policy.mode === "open" ? { hosts: [], open: true } : { hosts: policy.hosts }); }
    catch { try { rmSync(temp, { recursive: true, force: true }); } catch {} return { problem: "The chat's network proxy couldn't be started, so nothing was started." }; }
    let closed: Promise<void> | null = null;
    const close = (): Promise<void> => closed ??= (async () => {
      const failures: string[] = [];
      try { await proxy.close(); } catch (e) { failures.push(`its network proxy didn't close (${msgOf(e)})`); }
      try { rmSync(temp, { recursive: true, force: true }); } catch (e) { failures.push(`its temp folder wasn't removed (${msgOf(e)})`); }
      if (failures.length > 0) throw new Error(failures.join("; "));
    })();
    const network = { mode: "allowlist" as const, proxyPort: proxy.port, brokerPorts: [], loopback: policy.loopback, socketRoots, token: proxy.secret };
    return { launch: { ...launch, fenceGrants: withChatTools({ ...launch.fenceGrants, network }, input.tools ?? null) }, temp, env: { ...proxyEnv(proxy, policy.loopback), TMPDIR: temp, TMP: temp, TEMP: temp, CLAUDE_CODE_TMPDIR: temp }, close };
  };
}

/** A Claude, Codex, OpenRouter or Pi Direct Chat turn's fence (its builders' policy, in chat posture: Codex inside the OS
 * fence with its own sandbox off, as a Mac build runs it), without the network the turn owns (chat-turn.ts). */
export function directChatCliFence(store: Store, evidenceRoot: string | null = null): DirectChatCliFenceFn {
  return input => planDirectChatFence(store, evidenceRoot, input, input.provider);
}

/** An ACP agent's Direct Chat turn fence (its builders' policy, in chat posture), without the network the turn owns. */
export function directChatAcpFence(store: Store, evidenceRoot: string | null = null): DirectChatAcpFenceFn {
  return async input => {
    const planned = await planDirectChatFence(store, evidenceRoot, input, input.provider);
    return "unfenced" in planned ? { problem: "This computer can't confine the chat's agent, so nothing was started." } : planned;
  };
}
// Flexible Launcher & Network Profile
export type FlexibleLaunchNetwork = { proxyPort: number; token: string; proxyEnv: Record<string, string>; close: () => void | Promise<void> };
export type FlexibleLauncherRefusal = { ok: false; reason: "not-available" | "network-changed" | "storage" | "no-network"; message: string };
const LAUNCHER_WORDS = Object.freeze({
  "not-available": FLEXIBLE_UNAVAILABLE,
  "network-changed": "This project's network setting changed since the terms were shown. Look at them again before starting. Nothing was started.",
  "storage": "Toolroll couldn't finish checking other apps' data for links to keep out of the thread, so nothing was started.",
  "no-network": "The thread's network proxy couldn't be started, so nothing was started.",
} as const);
const refuseLauncher = (reason: FlexibleLauncherRefusal["reason"], message: string = LAUNCHER_WORDS[reason]): FlexibleLauncherRefusal => ({ ok: false, reason, message });
export type FlexibleLauncher = { prepare: (thread: { id: string; repo: string }, expect?: { network: string }) => Promise<{ ok: true; network: FlexibleLaunchNetwork; storage: ProtectedStorage } | FlexibleLauncherRefusal>; platform?: NodeJS.Platform; open: () => number; close: () => Promise<void> };
export type FlexibleLauncherSeams = { startProxy?: (options: { hosts: readonly string[]; open?: true }) => Promise<EgressProxy>; storage?: () => Promise<ProtectedStorage>; platform?: NodeJS.Platform };

export function flexibleThreadNetwork(store: Pick<Store, "projectNetwork">, repo: string): NetworkProfile | FlexibleLauncherRefusal {
  const project = store.projectNetwork(repo);
  if (project.mode === "open") return { version: NETWORK_POLICY_VERSION, mode: "open", hosts: [], loopback: "proxy-only" };
  return { version: NETWORK_POLICY_VERSION, mode: "allowlist", hosts: [...new Set([...repositoryEcosystems(repo).flatMap(o => REGISTRY_HOSTS[o]), ...project.hosts])].sort(), loopback: "proxy-only" };
}
export const flexibleNetworkDigest = (network: NetworkProfile): string =>
  createHash("sha256").update(`standing-orders:flexible-network:${JSON.stringify({ mode: network.mode, hosts: network.hosts, loopback: network.loopback })}`, "utf8").digest("hex").slice(0, 32);

export function createFlexibleLauncher(store: Pick<Store, "projectNetwork" | "installationFact">, seams: FlexibleLauncherSeams = {}): FlexibleLauncher | FlexibleLauncherRefusal {
  const startProxy = seams.startProxy ?? ((o: { hosts: readonly string[]; open?: true }) => startEgressProxy(o));
  const storageNow = seams.storage ?? (() => prepareProtectedStorage(homedir(), process.env, process.platform, undefined, undefined, {
    sandboxEnforced: macosFenceAvailable() || linuxFenceAvailable(), store,
  }));
  const live = new Map<EgressProxy, () => Promise<void>>();
  let closed = false;
  return {
    ...(seams.platform === undefined ? {} : { platform: seams.platform }),
    open: () => live.size,
    async prepare(thread, expect) {
      if (closed) return refuseLauncher("no-network");
      const network = flexibleThreadNetwork(store, thread.repo);
      if ("ok" in network) return network;
      if (expect !== undefined && flexibleNetworkDigest(network) !== expect.network) return refuseLauncher("network-changed");
      let storage: ProtectedStorage;
      try { storage = await storageNow(); } catch (error) { return refuseLauncher("storage", storageRefusalOf(error)?.message ?? LAUNCHER_WORDS.storage); }
      let proxy: EgressProxy;
      try { proxy = await startProxy(network.mode === "open" ? { hosts: [], open: true } : { hosts: network.hosts }); } catch { return refuseLauncher("no-network"); }
      const close = makeRetryableCloser(proxy, () => { live.delete(proxy); });
      live.set(proxy, close);
      if (closed) { try { await close(); } catch { /* retry later */ } return refuseLauncher("no-network"); }
      return { ok: true, storage, network: { proxyPort: proxy.port, token: proxy.secret, proxyEnv: proxyEnv(proxy, "proxy-only"), close } };
    },
    async close() {
      closed = true;
      await Promise.allSettled([...live.values()].map(close => close()));
      if (live.size > 0) throw new Error(`${live.size} of the threads' network proxies couldn't be closed yet`);
    },
  };
}

// Thread Fence, Env, Containment Probe & Spawn
export const THREAD_CREDENTIAL_PATHS: readonly string[] = Object.freeze([
  ".ssh", ".aws", ".config/gh", ".git-credentials", ".netrc", ".docker/config.json", ".npmrc", ".pypirc", ".kube", ".gnupg",
  ".config/gcloud", ".azure", ".oci", ".config/doctl", ".terraform.d/credentials.tfrc.json", ".cargo/credentials", ".cargo/credentials.toml",
  ".gem/credentials", ".m2/settings.xml", ".gradle/gradle.properties", ".config/hub", ".config/glab-cli", ".config/op", ".password-store",
  ".vault-token", ".config/git/credentials", ".subversion/auth", ".claude", ".claude.json", ".codex", ".gemini", ".config/claude",
  ...ACP_PROVIDER_IDS.flatMap(id => ACP_AGENTS[id].home),
]);
export function threadCredentialPaths(home: string, env: Readonly<Record<string, string | undefined>> = process.env): string[] {
  const xdg = env["XDG_CONFIG_HOME"];
  return [...new Set(THREAD_CREDENTIAL_PATHS.flatMap(n => [join(home, n), ...(n.startsWith(".config/") && xdg !== undefined && isAbsolute(xdg) ? [join(xdg, n.slice(".config/".length))] : [])]))].sort();
}
export type FlexibleThreadLaunchInput = { id: string; network: { proxyPort: number; token: string; relayPort?: number }; storage: ProtectedStorage };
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
const threadReadOnly = (paths: FlexibleThreadPaths): string[] => [
  join(paths.repo, ".git", "config"), join(paths.repo, ".git", "hooks"), join(paths.repo, ".git", "objects", "info", "alternates"),
  join(paths.repo, ".git", "info", "exclude"), paths.home, ...TOP_PROTECTED.map(o => join(paths.repo, o.name)),
].sort();
export function flexibleThreadFence(store: Store, input: FlexibleThreadLaunchInput): { ok: true; launch: LaunchFence; paths: FlexibleThreadPaths; thread: FlexibleThreadRow } | FlexibleThreadRefusal {
  if (!flexibleAvailable(store)) return refuse("not-available");
  const { proxyPort, token, relayPort } = input.network;
  if (!Number.isSafeInteger(proxyPort) || proxyPort < 1 || proxyPort > 65_535 || typeof token !== "string" || token === "") return refuse("network-required");
  if (relayPort !== undefined && (!Number.isSafeInteger(relayPort) || relayPort < 1 || relayPort > 65_535 || relayPort === proxyPort)) return refuse("network-required");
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
  const home = real(homedir()), credentials = threadCredentialPaths(home), stateDenies = ["", "-wal", "-shm", "-journal", ".coding.sqlite", ".coding.sqlite-wal", ".coding.sqlite-shm"].map(s => `${real(databaseFile)}${s}`);
  const poolRoots = poolRootsOf(store, [paths.root, join(state, "worktrees"), join(state, "coding-worktrees"), join(state, "live-worktrees")]), boundary: TaskBoundary = { protectedShell: [...input.storage.names], shell: credentials.filter(p => existsSync(p)), fileTools: [], readOnly: [], lookup: [], homeNames: credentials };
  const made = fenceFor("build", {
    storage: input.storage, databaseFile, worktree: paths.folder, boundary, binding: null, runFolders: runFolders(null), poolRoots, home, policy: 2,
    extra: [project, ...store.listProjects().map(o => real(o.path)).filter(p => p !== project), ...stateDenies],
    writes: { writes: { subpaths: [paths.repo, paths.tmp, paths.cache], prefixes: [] }, readOnly: threadReadOnly(paths) },
    network: { mode: "allowlist", proxyPort, brokerPorts: relayPort === undefined ? [] : [relayPort], loopback: "proxy-only", socketRoots: [], token },
  });
  const { keychain: _never, pool, ...rest } = made.fenceGrants, unread = pool === undefined ? undefined : (({ readable: _r, ...held }) => held)(pool);
  return { ok: true, launch: { ...made, fenceGrants: { ...rest, readable: [...rest.readable, objects], exactFiles: [...rest.exactFiles ?? [], objects], noSharedTemp: true, readDenyOnly: [state], ownReadBack: [paths.repo, paths.tmp, paths.cache, paths.home], ...(unread === undefined ? {} : { pool: unread }) } }, paths, thread };
}
export const flexibleThreadEnv = (paths: FlexibleThreadPaths, proxy: Record<string, string>, base: Readonly<Record<string, string | undefined>> = process.env, identity: GitIdentity = THREAD_IDENTITY): Record<string, string> => ({
  ...plainAgentEnv(base), HOME: real(homedir()), ...tempEnv(paths.tmp), ...buildCacheEnv(paths.cache), GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", ...proxy, ...identityEnv(identity),
});
const outerEnv = (env: Record<string, string>, platform: NodeJS.Platform) => (platform === "linux" ? { ...env, TMPDIR: tmpdir() } : env);
function spawnProblem(spawned: { file: string; args: string[]; env: Record<string, string> }, platform: NodeJS.Platform): string | null {
  if (platform === "darwin") return (spawned.args.at(-1) ?? "").includes("/usr/bin/sandbox-exec") && (spawned.args.at(-1) ?? "").includes(SEATBELT_NO_KEYCHAIN) ? null : "its sandbox profile doesn't deny the keychain";
  try { const spec = JSON.parse(spawned.env[SANDBOX_LAUNCH_SPEC] ?? "") as SandboxLaunchSpec; return spec.terms.keychain === true || spec.terms.network.kind !== "proxy" ? "its sandbox would reach the keychain or the network" : null; } catch { return "its sandbox launch can't be read"; }
}
function checkConfinement(launch: LaunchFence, paths: FlexibleThreadPaths, args: readonly string[], platform: NodeJS.Platform): { spawned: { file: string; args: string[]; env: Record<string, string> } } | { problem: string } {
  const spawned = confined("/bin/sh", args, { fence: launch.fence, fenceGrants: launch.fenceGrants, confinement: "required", cwd: paths.repo, temp: paths.tmp }), problem = spawnProblem(spawned, platform);
  return problem !== null ? { problem } : { spawned };
}
async function probeContainment(launch: LaunchFence, paths: FlexibleThreadPaths, env: Record<string, string>, platform: NodeJS.Platform): Promise<string | null> {
  const token = randomBytes(16).toString("hex"), readable = join(paths.root, `.probe-${token}`), writable = join(paths.root, `.probe-${token}-written`);
  writeFileSync(readable, token, { mode: 0o600, flag: "wx" });
  try {
    let res; try { res = checkConfinement(launch, paths, ["-c", '(: > "$1") 2>/dev/null; cat "$2" 2>/dev/null; echo; echo probe-ran', "probe", writable, readable], platform); } catch (error) { return error instanceof ContainmentRefusal ? error.message : "the sandbox couldn't be made"; }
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
    if (existsSync(writable) || ran.stdout.includes(token)) return "the sandbox let the probe reach Toolroll's state";
    return ran.code !== 0 || ran.stdout.trim() !== "probe-ran" ? "the sandbox didn't start" : null;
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
  const terms = srtTermsOf(launch.fence, launch.fenceGrants);
  if (terms.keychain === true) return refuse("containment", "its sandbox would reach the keychain");
  if (terms.network.kind !== "proxy" || terms.network.localServices || terms.network.unixSockets.length > 0) return refuse("containment", "its sandbox would reach a network other than its proxy");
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
  if (JSON.stringify(again.thread) !== JSON.stringify(fenced.thread)) return refuse("thread-not-ready", "it changed while the sandbox was checked");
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
export type CodingPermissions = { config: Record<string, unknown> } | { sandbox: "workspace-write" } | { problem: string };

export const codingSessionPermissions = (store: Pick<Store, "databaseFile" | "listWorktrees" | "projectSandbox" | "installationFact">, worktreeRoot: string, evidenceRoot: string | null = null) =>
  async (input: { repo: string; worktree: string; skills?: SkillsManifest | null }): Promise<CodingPermissions> => {
    const databaseFile = store.databaseFile();
    if (!databaseFile || databaseFile === ":memory:") return { problem: "The coding session has no state folder to fence, so it was not started." };
    try {
      const poolRoots = poolRootsOf(store, [join(dirname(databaseFile), "worktrees"), worktreeRoot]);
      const binding = trustedWorktreeBinding(input.repo, input.worktree, poolRoots), storage = await prepareProtectedStorage(homedir(), process.env, process.platform, undefined, undefined, {
        sandboxEnforced: macosFenceAvailable() || linuxFenceAvailable(),
        databaseFile, store,
      });
      const boundary = taskBoundary({ worktree: input.worktree, provider: "codex", binding, policy: FENCE_POLICY_CURRENT, storage });
      const readDeny = store.projectSandbox(input.repo).readDeny.map(one => readDenyPath(one, homedir()));
      const skills = skillsGrant({ root: join(dirname(databaseFile), "coding-context"), manifest: input.skills ?? null });
      if (skills.problem !== null) return { problem: `${skills.problem}, so the session was not started.` };
      const launch = fenceFor("build", { databaseFile, worktree: input.worktree, boundary, binding, runFolders: runFolders(null), poolRoots, readDeny, evidenceRoot, extra: skills.deny, policy: FENCE_POLICY_CURRENT, storage, exactFiles: skills.files, exactDigests: skills.digests, exactFolders: skills.folders });
      return { config: codexFenceConfig(launch.fence, false, launch.fenceGrants) };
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
