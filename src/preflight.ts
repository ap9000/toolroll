/**
 * The first terminal start's preflight (easy-start.ts), besides the sandbox (its own seam): everything else that would
 * stop Toolroll here, found at once before anything is made, each with its fix — the same checks `toolroll doctor`
 * reports (git-floor.ts, process-identity.ts). A browser that can't open is advice, never a blocker: the terminal
 * workbench needs none. Nothing here decides security: every condition is checked again where it is used.
 */
import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { ACP_AGENTS, isAcpProvider } from "./acp-agents.js";
import { AGENT_SETUP, detectAgents, type DetectedAgent } from "./agent-detect.js";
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
export type ProviderReadiness = { provider: ProviderId; name: string; ready: boolean; checks: ReadinessCheck[]; fixes: string[] };

/** Where the command was (or wasn't) found: on Toolroll's own PATH, or only in one of the usual install folders. */
export type PathFacts = { resolved: string | null; foundElsewhere: string | null };

/** The command an agent runs as, from the tables agent-detect.ts and acp-agents.ts already keep (OpenRouter runs through Codex). */
export function binaryOf(provider: DetectedAgent["id"]): string {
  if (isAcpProvider(provider)) return ACP_AGENTS[provider].binary;
  if (provider === "openrouter") return "codex";
  return AGENT_SETUP[provider].signInRun?.binary ?? provider;
}

const code = (command: string): string => `\`${command}\``;
/** A sentence about the agent's install: its command, or (for an agent with none) the note or a plain instruction. */
function installFix(agent: DetectedAgent): string {
  const setup = AGENT_SETUP[agent.id];
  if (agent.id === "openrouter") return `Install Codex first (${code(AGENT_SETUP.codex.install ?? "npm install -g @openai/codex")}): OpenRouter runs through it.`;
  if (setup.install !== null) return `Install ${agent.name}: run ${code(setup.install)}.`;
  return `Install ${agent.name} (${code(binaryOf(agent.id))}) on this computer.`;
}

/**
 * The mapping from what detection and the PATH look-up found to the four checks and numbered fixes. No I/O.
 * Fix order: install, PATH, sign in, set up; each once.
 */
export function readinessOf(agent: DetectedAgent, facts: PathFacts, home = ""): ProviderReadiness {
  const setup = AGENT_SETUP[agent.id];
  const binary = binaryOf(agent.id);
  const installed = agent.state !== "not-installed";
  const checks: ReadinessCheck[] = [];
  const fixes: string[] = [];
  const addFix = (fix: string): void => { if (!fixes.includes(fix)) fixes.push(fix); };
  const shown = (folder: string): string => (home !== "" && (folder === home || folder.startsWith(`${home}/`)) ? `~${folder.slice(home.length)}` : folder);

  checks.push({ id: "installed", ok: installed, detail: installed ? `${agent.name} is installed.` : `${agent.name} isn't installed on this computer.` });
  if (!installed) addFix(installFix(agent));

  const onPath = facts.resolved !== null;
  if (onPath) checks.push({ id: "path", ok: true, detail: `${code(binary)} is on the PATH Toolroll runs with.` });
  else if (facts.foundElsewhere !== null) {
    checks.push({ id: "path", ok: false, detail: `${code(binary)} is in ${shown(facts.foundElsewhere)}, which isn't on the PATH Toolroll runs with.` });
    addFix(`Add ${shown(facts.foundElsewhere)} to the PATH Toolroll runs with, then restart Toolroll.`);
  } else {
    checks.push({ id: "path", ok: false, detail: `${code(binary)} isn't on the PATH Toolroll runs with.` });
    if (installed) addFix(`Add the folder holding ${code(binary)} to the PATH Toolroll runs with, then restart Toolroll.`);
  }

  if (!installed) {
    checks.push({ id: "signed-in", ok: false, detail: "Install it first." });
    checks.push({ id: "set-up", ok: false, detail: "Install it first." });
  } else {
    if (agent.state === "signed-in") checks.push({ id: "signed-in", ok: true, detail: agent.how === null ? "Signed in." : `Signed in (${agent.how}).` });
    else if (agent.state === "unknown") {
      checks.push({ id: "signed-in", ok: false, detail: "Couldn't tell whether it's signed in." });
      addFix(`Check again in a moment${agent.signIn === null ? "" : `; if it stays unclear, run ${code(agent.signIn)}`}.`);
    } else {
      checks.push({ id: "signed-in", ok: false, detail: agent.id === "openrouter" ? "No OpenRouter key is set." : "Not signed in." });
      if (agent.id === "openrouter") { if (setup.key !== null) addFix(setup.key); }
      else {
        const command = agent.signIn ?? setup.signIn;
        if (command !== null) addFix(`Sign in: run ${code(command)}.`);
        if (setup.key !== null) addFix(setup.key);
      }
    }
    // "Settings → Models" is a routing choice, not something missing: it never blocks a task named for this agent.
    const missing = agent.next !== null && !agent.next.includes("Settings → Models");
    if (!missing) checks.push({ id: "set-up", ok: true, detail: "Nothing else to set up." });
    else {
      checks.push({ id: "set-up", ok: false, detail: agent.next ?? "One more step to set up." });
      // A signed-out agent's one-time check can't pass yet: sign-in comes first, and its fix is already listed.
      if (agent.state === "signed-in" || setup.check !== null) addFix(setup.check !== null ? `Check it once: run ${code(setup.check)}.` : agent.next ?? "");
    }
  }
  return { provider: agent.id, name: agent.name, ready: checks.every(one => one.ok), checks, fixes: checks.every(one => one.ok) ? [] : fixes };
}

export type PreflightOptions = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Detection (default: detectAgents with this env and home). */
  detect?: () => Promise<{ agents: DetectedAgent[] }>;
  /** Whether a file is an executable file (default: stat and the execute bit; nothing is run). */
  isExecutable?: (file: string) => boolean;
};

function executableFile(file: string): boolean {
  try { if (!statSync(file).isFile()) return false; accessSync(file, constants.X_OK); return true; } catch { return false; }
}

/** The usual install folders, besides the PATH: npm's global bin under home, the user bins, Homebrew, and the active nvm version. */
export function knownInstallFolders(home: string, env: NodeJS.ProcessEnv): string[] {
  const nvm = env["NVM_BIN"];
  return [join(home, ".npm-global", "bin"), join(home, ".local", "bin"), join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", ...(nvm !== undefined && isAbsolute(nvm) ? [nvm] : [])];
}

/** Resolve a command on the PATH, else in a usual install folder. Looks at files only. */
export function locateBinary(binary: string, env: NodeJS.ProcessEnv, home: string, isExecutable: (file: string) => boolean = executableFile): PathFacts {
  const onPath = (env["PATH"] ?? "").split(delimiter).filter(one => one !== "" && isAbsolute(one));
  for (const folder of onPath) if (isExecutable(join(folder, binary))) return { resolved: join(folder, binary), foundElsewhere: null };
  for (const folder of knownInstallFolders(home, env)) if (!onPath.includes(folder) && isExecutable(join(folder, binary))) return { resolved: null, foundElsewhere: folder };
  return { resolved: null, foundElsewhere: null };
}

/** Every supported agent's readiness: detection, then the PATH look-up for each, mapped by readinessOf. */
export async function providersReadiness(options: PreflightOptions = {}): Promise<ProviderReadiness[]> {
  const env = options.env ?? process.env;
  const home = options.home ?? env["HOME"] ?? homedir();
  const detection = await (options.detect ?? (() => detectAgents({ env, home })))();
  return detection.agents.map(agent => readinessOf(agent, locateBinary(binaryOf(agent.id), env, home, options.isExecutable), home));
}

export type DispatchReadiness = { ready: true } | { ready: false; message: string; fixes: string[] };

/** What task dispatch asks before starting one on `provider`: ready, or a plain message with the numbered fixes. */
export async function dispatchReadiness(provider: string, options: PreflightOptions = {}): Promise<DispatchReadiness> {
  const found = (await providersReadiness(options)).find(one => one.provider === provider);
  if (found === undefined) return { ready: false, message: "Toolroll doesn't know that agent.", fixes: [] };
  if (found.ready) return { ready: true };
  const first = found.checks.find(one => !one.ok);
  return { ready: false, message: `${found.name} isn't ready: ${first?.detail ?? "it needs a step first."}`, fixes: found.fixes };
}
