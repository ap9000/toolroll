/**
 * The first terminal start's preflight (easy-start.ts), besides the sandbox (its own seam): everything else that would
 * stop Toolroll here, found at once before anything is made, each with its fix — the same checks `toolroll doctor`
 * reports (git-floor.ts, process-identity.ts). A browser that can't open is advice, never a blocker: the terminal
 * workbench needs none. Nothing here decides security: every condition is checked again where it is used.
 */
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { runnerPathOf } from "./acp-inspect.js";
import { ACP_AGENTS, isAcpProvider, isKeyedProvider, type KeyedProviderId } from "./acp-agents.js";
import { AGENT_SETUP, agentUsesOf, detectAgents, type AgentUseFacts, type DetectedAgent } from "./agent-detect.js";
import { OWN_KEY_ENV, readAuthModeStrict, readProviderKey, type AuthMode } from "./keys.js";
import type { Store } from "./store.js";
import { noBrowserReason } from "./browser-open.js";
import { installedGitFloorProblem } from "./git-floor.js";
import { processIdentityProblem } from "./process-identity.js";
import type { ProviderId } from "./provider.js";

/** Each blocker as its lines (what, then how to fix it); advisories as one line each. */
export type Prerequisites = { blockers: string[][]; advisories: string[] };

export function startPrerequisites(deps: { gitFloorProblem?: () => string | null; processIdentityProblem?: () => string | null; noBrowser?: () => string | null } = {}): Prerequisites {
  const blockers: string[][] = [];
  const git = (deps.gitFloorProblem ?? installedGitFloorProblem)();
  if (git !== null) blockers.push([git]);
  const identity = (deps.processIdentityProblem ?? processIdentityProblem)();
  if (identity !== null) blockers.push([`${identity}.`]);
  const browser = (deps.noBrowser ?? (() => noBrowserReason()))();
  return { blockers, advisories: browser === null ? [] : [`No browser opens here (${browser}): the terminal workbench doesn't need one, and Toolroll prints its address.`] };
}

/**
 * One agent's readiness to take a task, checked before dispatch (the contract `toolroll doctor` and the web UI read).
 * `checks` in order: is the command installed, does it resolve on Toolroll's own PATH, is it signed in (or keyed), and is
 * anything else still to do (an ACP agent's one-time check). `fixes` are what to run or do, in order, numbered when shown;
 * empty when it is ready. Every string is fixed words or a command from agent-detect.ts AGENT_SETUP, never an agent's output.
 */
export type ReadinessCheckId = "installed" | "path" | "signed-in" | "set-up";
export type ReadinessCheck = { id: ReadinessCheckId; ok: boolean; detail: string };
export type ProviderReadiness = { provider: ProviderId; name: string; ready: boolean; checks: ReadinessCheck[]; fixes: string[];
  /** Set when not ready: what is certain. "not-installed" (found nowhere), "sign-in" (signed out, no usable key, or an unreadable auth mode). Absent when the cause is only unknown or unproven. */
  definite?: "not-installed" | "sign-in" };

/** Where the command was (or wasn't) found: on the runner's PATH, or only in one of the usual install folders (a description, see describeFolder). */
export type PathFacts = { resolved: string | null; foundElsewhere: string | null };

/** The command an agent runs as, from the tables agent-detect.ts and acp-agents.ts already keep (OpenRouter runs through Codex). */
export function binaryOf(provider: DetectedAgent["id"]): string {
  if (isAcpProvider(provider)) return ACP_AGENTS[provider].binary;
  if (provider === "openrouter") return "codex";
  return AGENT_SETUP[provider].signInRun?.binary ?? provider;
}

const code = (command: string): string => `\`${command}\``;
const NVM_FOLDER = "nvm's active Node folder";
/** Where the exact repair for an install Toolroll can't check lives: it names paths, so readiness only points at it. */
const SEE_AGENTS = `See why Toolroll can't check it: run ${"`toolroll agents`"} and follow its repair.`;

/** A folder as it may be shown: under home with ~, one of the two public system folders, or nvm's fixed words; never another raw path. */
export function describeFolder(folder: string, home: string): string {
  if (folder === NVM_FOLDER || folder === "/opt/homebrew/bin" || folder === "/usr/local/bin") return folder;
  if (home !== "" && folder.startsWith(`${home}/`)) return `~${folder.slice(home.length)}`;
  return "a folder that isn't on the PATH";
}

/** What readinessOf needs besides the agent: the rest of the detection, Toolroll's records, and the credentials Toolroll holds. */
export type ReadinessContext = {
  home?: string;
  all?: readonly DetectedAgent[];
  facts?: AgentUseFacts;
  /** Keyed agents' auth mode as runs read it (keys.ts readAuthModeStrict); "unreadable" when its file is damaged. Default: subscription. */
  authMode?: AuthMode | "unreadable";
  /** Whether the key a Toolroll run of this agent would use is there (gemini: GEMINI_API_KEY or the saved key; openrouter: its key). */
  keyUsable?: boolean;
};

function installFix(agent: DetectedAgent): string {
  const setup = AGENT_SETUP[agent.id === "openrouter" ? "codex" : agent.id];
  const name = agent.id === "openrouter" ? "Codex" : agent.name;
  if (setup.install !== null) return `Install ${name}: run ${code(setup.install)}.`;
  return `Install ${name} (${code(binaryOf(agent.id))}) on this computer.`;
}
const keyFix = (id: string): string => `Save an API key: pipe it in with ${code(`toolroll keys set ${id} < key.txt`)}.`;

/**
 * The mapping from what detection, Toolroll's own build-eligibility rule (agent-detect.ts agentUsesOf) and the PATH
 * look-up found to the four checks and the numbered fixes. No I/O. `ready` is exactly the build rule's answer, plus the
 * PATH check. Fix order: trust repair (alone), install, PATH, sign in / key, set up; each once.
 */
export function readinessOf(agent: DetectedAgent, facts: PathFacts, context: ReadinessContext = {}): ProviderReadiness {
  const home = context.home ?? "";
  const build = agentUsesOf(agent, context.all ?? [agent], context.facts ?? {}).build;
  const checks: ReadinessCheck[] = [];
  const fixes: string[] = [];
  const addFix = (fix: string | null): void => { if (fix !== null && fix !== "" && !fixes.includes(fix)) fixes.push(fix); };
  const binary = binaryOf(agent.id);
  const elsewhere = facts.foundElsewhere;
  const installed = agent.state !== "not-installed";
  const onPath = facts.resolved !== null;
  const acp = isAcpProvider(agent.id);
  // A native agent whose sign-in Toolroll couldn't read (its install failed the trust check, its trust records couldn't be
  // read, its status command exited 127, or it just didn't answer): never advise running that install. Only a confirmed
  // signed-out state gets a sign-in command; the exact repair, which names paths, stays in `toolroll agents`.
  const nativeUnknown = agent.state === "unknown" && !acp;

  const found = installed || elsewhere !== null;
  checks.push({ id: "installed", ok: found, detail: found ? `${agent.name} is installed.` : `${agent.name} isn't installed on this computer.` });
  // OpenRouter runs through Codex: Codex first, then its own key, each listed while missing.
  if (!found) addFix(installFix(agent));

  if (onPath) checks.push({ id: "path", ok: true, detail: `${code(binary)} is on the PATH Toolroll runs with.` });
  else if (elsewhere !== null) {
    const where = describeFolder(elsewhere, home);
    checks.push({ id: "path", ok: false, detail: `${code(binary)} is in ${where}, which isn't on the PATH Toolroll runs with.` });
    addFix(`Add ${where} to the PATH Toolroll runs with, then restart Toolroll.`);
  } else {
    checks.push({ id: "path", ok: false, detail: `${code(binary)} isn't on the PATH Toolroll runs with.` });
    if (found) addFix(`Add the folder holding ${code(binary)} to the PATH Toolroll runs with, then restart Toolroll.`);
  }

  const mode = context.authMode ?? "subscription";
  const unreadableMode = mode === "unreadable" && agent.state !== "not-installed";
  const geminiKeyless = agent.id === "gemini" && agent.state === "signed-in" && agent.how === "API key" && context.keyUsable === false;
  // A run on a key reads the saved key (or its environment variable): a key file that doesn't read as a key is no key.
  const keyless = !geminiKeyless && agent.state === "signed-in" && context.keyUsable === false && (agent.id === "openrouter" || (mode === "api-key" && agent.id !== "gemini"));
  const acpUnknownOk = acp && agent.state === "unknown" && build.ready;
  const signedIn = !unreadableMode && ((agent.state === "signed-in" && build.mark !== "sign in" && !geminiKeyless && !keyless) || acpUnknownOk);
  if (agent.state === "not-installed") {
    checks.push({ id: "signed-in", ok: false, detail: "Needs it installed on the PATH first." });
    if (agent.id === "openrouter" && context.keyUsable === false) addFix(keyFix("openrouter"));
  } else {
    const detail = signedIn ? (acpUnknownOk ? "Its one-time check passed here." : agent.how === null ? "Signed in." : `Signed in (${agent.how}).`)
      : unreadableMode ? "Its sign-in setting can't be read, so Toolroll won't run it."
      : nativeUnknown && agent.next !== null ? "Toolroll couldn't run its sign-in check."
      : geminiKeyless ? "Only GOOGLE_API_KEY is set, and Toolroll's Gemini runs use GEMINI_API_KEY."
      : keyless ? "No usable API key is saved."
      : agent.state === "unknown" ? (acp ? "Its sign-in can't be read here; the one-time check proves it." : "Couldn't tell whether it's signed in.")
      : agent.id === "openrouter" ? "No OpenRouter key is set." : mode === "api-key" && agent.id !== "pi" ? "No API key is saved." : "Not signed in.";
    checks.push({ id: "signed-in", ok: signedIn, detail });
    if (!signedIn) {
      if (unreadableMode) addFix(`Choose how it signs in again: run ${code(`toolroll keys auth ${agent.id} subscription`)} (or ${code("api-key")}).`);
      // With no diagnosis, nothing (not even `toolroll agents`, whose report may suggest the agent's own login) is
      // pointed at: Toolroll may have refused the install for a reason it couldn't name.
      else if (nativeUnknown) addFix(agent.next !== null ? SEE_AGENTS : "Toolroll couldn't read its sign-in just now. Check again in a moment.");
      else if (keyless) addFix(keyFix(agent.id));
      else if (geminiKeyless) addFix(`Set GEMINI_API_KEY, or save a key: run ${code("toolroll keys set gemini < key.txt")}.`);
      else if (agent.id === "openrouter") addFix(keyFix("openrouter"));
      else if (agent.state === "signed-out" || build.mark === "sign in") {
        if ((agent.id === "claude" || agent.id === "codex" || agent.id === "gemini") && mode === "api-key") addFix(agent.id === "gemini" ? AGENT_SETUP.gemini.key : keyFix(agent.id));
        // Pi builds read only Pi's default folder (pi-build.ts): a login made under PI_CODING_AGENT_DIR never reaches them.
        else if (agent.id === "pi" && agent.how === "custom folder") addFix(`Unset PI_CODING_AGENT_DIR, then sign in: run ${code(AGENT_SETUP.pi.signIn ?? "pi /login")}.`);
        else addFix(build.fix === null ? null : `Sign in: run ${code(build.fix)}.`);
      }
    }
  }
  // An installed ACP agent that isn't signed out builds once its one-time check stands here (agent-detect.ts buildUseOf).
  const checkOnce = acp && agent.state !== "not-installed" && agent.state !== "signed-out" && !build.ready;
  checks.push(agent.state === "not-installed" ? { id: "set-up", ok: false, detail: "Needs it installed on the PATH first." }
    : { id: "set-up", ok: !checkOnce, detail: checkOnce ? "Its one-time check hasn't passed on this computer." : "Nothing else to set up." });
  if (checkOnce) addFix(build.fix === null ? null : `Check it once: run ${code(build.fix)}.`);

  const ready = build.ready && checks.every(one => one.ok);
  if (!ready && fixes.length === 0) fixes.push(`See what it still needs: run ${code("toolroll agents")}.`);
  // Certain causes only: a failed status command, a timeout, an unchecked ACP agent or a PATH problem is never one.
  const definite = ready ? undefined
    : agent.state === "not-installed" && elsewhere === null ? "not-installed" as const
    : !acp && (unreadableMode || keyless || geminiKeyless || agent.state === "signed-out") ? "sign-in" as const
    : undefined;
  return { provider: agent.id, name: agent.name, ready, checks, fixes: ready ? [] : fixes, ...(definite === undefined ? {} : { definite }) };
}

export type PreflightOptions = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Toolroll's records: with them an ACP agent's earlier one-time check counts (as in `toolroll agents`). */
  store?: Store;
  databaseFile?: string;
  /** Detection (default: detectAgents on the runner PATH, with the store's check evidence when there is one). */
  detect?: (env: NodeJS.ProcessEnv) => Promise<{ agents: DetectedAgent[] }>;
  /** What each agent can be used for needs these (default: the store's ACP models when there is a store). */
  facts?: AgentUseFacts;
  /** Whether a file is an executable file (default: stat and the execute bit; nothing is run). */
  isExecutable?: (file: string) => boolean;
  authMode?: (provider: DetectedAgent["id"]) => AuthMode | "unreadable";
  /** Whether the key a run would use is there (default: keys.ts and the environment). */
  keyUsable?: (provider: KeyedProviderId) => boolean;
};

function executableFile(file: string): boolean {
  try { if (!statSync(file).isFile()) return false; accessSync(file, constants.X_OK); return true; } catch { return false; }
}

/** The usual install folders besides the PATH, as [folder, how it may be shown]. */
export function knownInstallFolders(home: string, env: NodeJS.ProcessEnv): { folder: string; shown: string }[] {
  const nvm = env["NVM_BIN"];
  const own = [".npm-global/bin", ".local/bin", ".bun/bin"].map(rel => ({ folder: join(home, rel), shown: join(home, rel) }));
  const system = ["/opt/homebrew/bin", "/usr/local/bin"].map(folder => ({ folder, shown: folder }));
  return [...own, ...system, ...(nvm !== undefined && isAbsolute(nvm) ? [{ folder: nvm, shown: NVM_FOLDER }] : [])];
}

/** Resolve a command on `env.PATH` (the runner's), else in a usual install folder not already on it. Looks at files only. */
export function locateBinary(binary: string, env: NodeJS.ProcessEnv, home: string, isExecutable: (file: string) => boolean = executableFile): PathFacts {
  const onPath = (env["PATH"] ?? "").split(delimiter).filter(one => one !== "" && isAbsolute(one));
  for (const folder of onPath) if (isExecutable(join(folder, binary))) return { resolved: join(folder, binary), foundElsewhere: null };
  for (const { folder, shown } of knownInstallFolders(home, env)) if (!onPath.includes(folder) && isExecutable(join(folder, binary))) return { resolved: null, foundElsewhere: shown };
  return { resolved: null, foundElsewhere: null };
}

/** Every supported agent's readiness, the way `toolroll agents` detects them (runner PATH, the store's check evidence). */
export async function providersReadiness(options: PreflightOptions = {}): Promise<ProviderReadiness[]> {
  const baseEnv = options.env ?? process.env;
  const home = options.home ?? baseEnv["HOME"] ?? homedir();
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: runnerPathOf({ env: baseEnv, home }) };
  const store = options.store;
  const welcome = store === undefined ? null : await import("./welcome-facts.js");
  // An ACP agent's models count only while its check stands on THIS computer's runner for the current launch, with no
  // failed check since (welcome-facts.ts acpCheckedHere): another runner's pass, a changed launcher or a later failure never does.
  const checkedHere = store === undefined || welcome === null ? null : welcome.acpCheckedHere(store, { env: baseEnv, home });
  const modelsHere = store === undefined || welcome === null ? null : welcome.acpModelsHere(store);
  const defaults: AgentUseFacts = checkedHere === null || modelsHere === null ? {} : { acpModels: provider => checkedHere(provider) ? modelsHere(provider) : null };
  // A caller's own facts replace only the properties they name.
  const merged: AgentUseFacts = { ...defaults, ...(options.facts ?? {}) };
  // The local-check gate applies to any models list, the caller's own included.
  const offered = merged.acpModels;
  const facts: AgentUseFacts = checkedHere === null || offered === undefined ? merged : { ...merged, acpModels: provider => checkedHere(provider) ? offered(provider) : null };
  const detect = options.detect ?? (async (runEnv: NodeJS.ProcessEnv) => detectAgents({ env: runEnv, home,
    ...(store === undefined || welcome === null ? {} : { acpChecked: welcome.acpCheckedHere(store, { env: runEnv, home }), acpCheckEvidence: welcome.acpCheckEvidenceHere(store), store }),
    ...(options.databaseFile === undefined ? {} : { databaseFile: options.databaseFile }) }));
  const detection = await detect(env);
  // A saved key counts only when it reads as a key (an empty or damaged file doesn't); its contents are never shown.
  const savedKey = (provider: KeyedProviderId): boolean => { try { return readProviderKey(provider, home) !== null; } catch { return false; } };
  const keyUsable = options.keyUsable ?? ((provider: KeyedProviderId) => savedKey(provider) || (provider === "gemini" ? (env["GEMINI_API_KEY"] ?? "") !== "" : OWN_KEY_ENV[provider].some(name => (env[name] ?? "") !== "")));
  // As runs read it (invoke.ts): a damaged auth-mode file is a refusal, never the subscription default.
  const authMode = options.authMode ?? ((provider: DetectedAgent["id"]) => { const strict = readAuthModeStrict(provider, home); return strict.ok ? strict.mode : "unreadable" as const; });
  return detection.agents.map(agent => readinessOf(agent, locateBinary(binaryOf(agent.id), env, home, options.isExecutable), {
    home, all: detection.agents, authMode: authMode(agent.id),
    facts,
    ...(isKeyedProvider(agent.id) ? { keyUsable: keyUsable(agent.id) } : {}),
  }));
}

export type DispatchReadiness = { ready: true } | { ready: false; message: string; fixes: string[]; definite?: "not-installed" | "sign-in" };

/** What task dispatch asks before starting one on `provider`: ready, or a plain message with the numbered fixes. */
export async function dispatchReadiness(provider: string, options: PreflightOptions = {}): Promise<DispatchReadiness> {
  const found = (await providersReadiness(options)).find(one => one.provider === provider);
  if (found === undefined) return { ready: false, message: "Toolroll doesn't know that agent.", fixes: [] };
  if (found.ready) return { ready: true };
  const first = found.checks.find(one => !one.ok);
  return { ready: false, message: `${found.name} isn't ready: ${first?.detail ?? "it needs a step first."}`, fixes: found.fixes, ...(found.definite === undefined ? {} : { definite: found.definite }) };
}

const DISPATCH_CHECK_MS = 4000;
const READY_FRESH_MS = 60_000;
const freshReady = new Map<string, number>();

/** Words for a refused dispatch: the message, then the numbered fixes. */
export function readinessWords(result: Extract<DispatchReadiness, { ready: false }>): string {
  return [result.message, ...result.fixes.map((fix, index) => `${index + 1}. ${fix}`)].join("\n");
}

/**
 * The dispatch gate: a block only on a definite answer (not installed, signed out, no usable key, unreadable auth mode).
 * Unknown, an error, or no answer within `timeoutMs` all proceed, as does a recent ready answer (not-ready is never cached).
 */
export async function dispatchBlock(provider: string, options: PreflightOptions & { timeoutMs?: number; now?: () => number } = {}): Promise<Extract<DispatchReadiness, { ready: false }> | null> {
  const now = options.now ?? Date.now;
  const key = `${provider}\0${options.home ?? ""}`;
  const seen = freshReady.get(key);
  if (seen !== undefined && now() - seen < READY_FRESH_MS) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const answer = await Promise.race([
      dispatchReadiness(provider, options),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), options.timeoutMs ?? DISPATCH_CHECK_MS); }),
    ]);
    if (answer === null) return null;
    if (answer.ready) { freshReady.set(key, now()); return null; }
    return answer.definite === undefined ? null : answer;
  } catch { return null; } finally { if (timer !== undefined) clearTimeout(timer); }
}
