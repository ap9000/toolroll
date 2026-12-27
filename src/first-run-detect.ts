/**
 * Fast, zero-config first-run detection of all 8 Tier-1 coding CLIs in parallel.
 *
 * Reuses provider metadata from `agent-detect.ts`, `acp-agents.ts`, `keys.ts`,
 * `provider-connection.ts`, and `attest.ts` — never duplicates commands or display names.
 * Every file check is stat-only (never opens credential files); every CLI status probe
 * runs in parallel under a tight bounded timeout (default 1,500 ms) so startup never hangs.
 */
import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { ACP_AGENTS, isKeyedProvider, type AcpProviderId, type KeyedProviderId } from "./acp-agents.js";
import { personPath } from "./program-folders.js";
import { AGENT_SETUP, type AgentDetection, type AgentUseFacts, type DetectedAgent } from "./agent-detect.js";
import { runnerPathOf } from "./acp-inspect.js";
import { binaryOf, locateBinary, readinessOf, type PathFacts } from "./preflight.js";
import { resolveExecutable } from "./attest.js";
import { run as execRun, type ExecResult } from "./exec.js";
import { keyStatus, OWN_KEY_ENV, readAuthModeStrict, readProviderKey } from "./keys.js";
import { FIRST_RUN_AGENT_IDS, plainSignInOf } from "./first-run.js";
import { fillDefaultRouting, type AcpOfferedModels } from "./model-choices.js";
import { acpCheckedHere, acpModelsHere } from "./welcome-facts.js";
import { signInFacts, type ProviderConnection } from "./provider-connection.js";
import type { Store } from "./store.js";

/** Tier-1 coding CLIs in deterministic default-preference order (first-run.ts owns the list: its sign-in command reads it too). */
export const FIRST_RUN_TIER1_IDS = FIRST_RUN_AGENT_IDS;

export type FirstRunAgentId = (typeof FIRST_RUN_TIER1_IDS)[number];
type FirstRunAgentStatus = "ready" | "needs-sign-in" | "not-installed";

/** Tight bounded timeout per CLI probe so startup never stalls on network or hung CLIs. */
const FIRST_RUN_DETECT_TIMEOUT_MS = 1_500;

export type FirstRunDetectedAgent = {
  id: FirstRunAgentId;
  name: string;
  binary: string;
  executablePath: string | null;
  status: FirstRunAgentStatus;
  /** Set by the browser projection: the agent can take a task now, whatever its state. */
  ready?: boolean;
  how: string | null;
  signInCommand: string | null;
  installCommand: string | null;
  recommended: boolean;
};

export type FirstRunDetection = {
  agents: FirstRunDetectedAgent[];
  readyAgents: FirstRunDetectedAgent[];
  recommendedDefault: FirstRunAgentId | null;
  readinessSummary: string;
  enrichedPath: string;
  checkedAt: string;
  tookMs: number;
};

export type FirstRunProbe = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env: Record<string, string> },
) => Promise<ExecResult>;

export type FirstRunDetectOptions = {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  timeoutMs?: number;
  probe?: FirstRunProbe;
  /** When false, skips spawning CLI status subprocesses (strictly read-only file/env checks). Default true. */
  allowCliProbe?: boolean;
  resolveBinary?: (binary: string, path: string) => string | null;
  filePresent?: (file: string) => boolean;
  readDir?: (dir: string) => string[];
  clock?: () => Date;
};

type Env = Readonly<Record<string, string | undefined>>;

type Tier1Spec = {
  id: FirstRunAgentId;
  name: string;
  binary: string;
  fallbackBinaries?: readonly string[];
  keyedProvider?: KeyedProviderId;
  extraKeyEnv?: readonly string[];
  keyHow?: string;
  authFiles?: (home: string, env: Env) => readonly string[];
  authFileHow?: string;
  cliProbe?: { args: readonly string[]; mode: "claude" | "codex" };
};

const xdg = (env: Env, name: string, home: string, fallback: string): string => {
  const value = env[name];
  return value !== undefined && isAbsolute(value) ? value : join(home, fallback);
};

const acpSpec = (
  id: Extract<FirstRunAgentId, AcpProviderId>,
  extra: Omit<Tier1Spec, "id" | "name" | "binary"> & { binary?: string },
): Tier1Spec => ({
  id,
  name: ACP_AGENTS[id].name,
  binary: extra.binary ?? ACP_AGENTS[id].binary,
  ...extra,
});

const TIER1_SPECS: readonly Tier1Spec[] = [
  {
    id: "claude",
    name: "Claude Code",
    binary: "claude",
    keyedProvider: "claude",
    cliProbe: { args: ["auth", "status", "--json"], mode: "claude" },
  },
  {
    id: "codex",
    name: "Codex",
    binary: "codex",
    keyedProvider: "codex",
    cliProbe: { args: ["login", "status"], mode: "codex" },
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    binary: "gemini",
    keyedProvider: "gemini",
    authFiles: home => [join(home, ".gemini", "oauth_creds.json")],
    authFileHow: "Google account",
  },
  acpSpec("grok", {
    extraKeyEnv: ["XAI_API_KEY", "GROK_API_KEY"],
    authFiles: (home, env) => [join(xdg(env, "GROK_HOME", home, ".grok"), "auth.json")],
    authFileHow: "xAI login",
  }),
  acpSpec("copilot", {
    extraKeyEnv: ["COPILOT_GITHUB_TOKEN", "GH_TOKEN", "GITHUB_TOKEN"],
    keyHow: "GitHub sign-in",
    authFiles: (home, env) => [
      join(home, ".copilot", "config.json"),
      join(xdg(env, "XDG_CONFIG_HOME", home, ".config"), "github-copilot", "hosts.json"),
      join(xdg(env, "XDG_CONFIG_HOME", home, ".config"), "github-copilot", "apps.json"),
    ],
    authFileHow: "GitHub login",
  }),
  acpSpec("kiro", {
    extraKeyEnv: ["KIRO_API_KEY"],
    authFiles: (home, env) => [
      join(home, ".kiro", "auth.json"),
      join(home, ".kiro", "credentials.json"),
      join(xdg(env, "XDG_DATA_HOME", home, join(".local", "share")), "kiro-cli", "data.sqlite3"),
    ],
    authFileHow: "Kiro login",
  }),
  acpSpec("amp", {
    binary: "amp",
    fallbackBinaries: [ACP_AGENTS.amp.binary],
    extraKeyEnv: ["AMP_API_KEY"],
    authFiles: (home, env) => [
      join(xdg(env, "XDG_DATA_HOME", home, join(".local", "share")), "amp", "secrets.json"),
      join(xdg(env, "XDG_CONFIG_HOME", home, ".config"), "amp", "auth.json"),
    ],
    authFileHow: "Amp login",
  }),
  acpSpec("droid", {
    extraKeyEnv: ["FACTORY_API_KEY"],
    authFiles: home => [
      join(home, ".factory", "auth.json"),
      join(home, ".factory", "credentials.json"),
    ],
    authFileHow: "Factory login",
  }),
];

function parseVersionTuple(name: string): [number, number, number] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(name);
  if (match === null) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersionsDesc(a: string, b: string): number {
  const va = parseVersionTuple(a);
  const vb = parseVersionTuple(b);
  if (va !== null && vb !== null) {
    if (va[0] !== vb[0]) return vb[0] - va[0];
    if (va[1] !== vb[1]) return vb[1] - va[1];
    return vb[2] - va[2];
  }
  if (va !== null) return -1;
  if (vb !== null) return 1;
  return b.localeCompare(a);
}

/**
 * Enrich PATH with standard Homebrew, local, Grok, and active nvm locations so GUI,
 * Finder, and non-interactive shells reliably discover every installed coding CLI.
 */
export function enrichFirstRunPath(
  env: Env = process.env,
  home: string = env["HOME"] ?? homedir(),
  readDir: (dir: string) => string[] = dir => readdirSync(dir),
): string {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string | undefined): void => {
    if (dir === undefined || dir === "" || !isAbsolute(dir) || seen.has(dir)) return;
    seen.add(dir);
    ordered.push(dir);
  };

  for (const part of personPath(env).split(delimiter)) add(part);
  // A throwaway test world (scripts/isolated-env.mjs) keeps exactly its own PATH, so the agents installed on the
  // computer underneath never show through (#654).
  if (env["TOOLROLL_PATH_AS_GIVEN"] === "1") return ordered.join(delimiter);

  add("/opt/homebrew/bin");
  add("/usr/local/bin");
  add(join(home, ".local", "bin"));
  add(join(home, ".grok", "bin"));

  if (env["NVM_BIN"] !== undefined) add(env["NVM_BIN"]);
  add(join(home, ".nvm", "current", "bin"));

  const nvmVersionsDir = join(home, ".nvm", "versions", "node");
  try {
    const versions = readDir(nvmVersionsDir).sort(compareVersionsDesc);
    if (versions.length > 0) add(join(nvmVersionsDir, versions[0]!, "bin"));
  } catch {
    // nvm is not installed; nothing to add.
  }

  return ordered.join(delimiter);
}

function defaultFilePresent(file: string): boolean {
  try {
    const seen = statSync(file);
    return seen.isFile() && seen.size > 0;
  } catch {
    return false;
  }
}

function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
    work.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      },
    );
  });
}

const defaultProbe: FirstRunProbe = (file, args, options) =>
  execRun(file, [...args], {
    timeoutMs: options.timeoutMs,
    maxBuffer: 32 * 1024,
    env: options.env,
    own: {},
  });

function hasApiKey(spec: Tier1Spec, home: string, env: Env): boolean {
  if (spec.keyedProvider !== undefined) {
    if (keyStatus(spec.keyedProvider, home).set) return true;
    if (OWN_KEY_ENV[spec.keyedProvider].some(name => (env[name] ?? "") !== "")) return true;
  }
  if (spec.extraKeyEnv !== undefined) {
    if (spec.extraKeyEnv.some(name => (env[name] ?? "") !== "")) return true;
  }
  return false;
}

function parseCliProbeReady(mode: "claude" | "codex", result: ExecResult, now: Date): string | null {
  const facts = signInFacts(mode, result, now);
  if (facts.state === "connected") {
    return facts.method ?? (mode === "claude" ? "Claude account" : "ChatGPT account");
  }
  if (mode === "claude" && result.code === 0 && !result.timedOut && !result.notFound) {
    try {
      const parsed = JSON.parse(result.stdout) as Record<string, unknown> | null;
      if (parsed?.loggedIn === true) return facts.method ?? "signed in";
    } catch {
      return null;
    }
  }
  if (mode === "codex" && result.code === 0 && !result.timedOut && !result.notFound) {
    const text = `${result.stdout}\n${result.stderr}`;
    if (/^Logged in using an? API key\b/m.test(text)) return "API key";
  }
  return null;
}

/** Plain-English readiness summary for CLI, Web, and macOS first-run surfaces. */
export function buildReadinessSummary(agents: readonly FirstRunDetectedAgent[]): string {
  const ready = agents.filter(one => one.status === "ready");
  if (ready.length > 0) {
    const names = ready.map(one => one.name).join(", ");
    const noun = ready.length === 1 ? "agent" : "agents";
    return `${ready.length} ${noun} ready (${names}) — pick a repo to start.`;
  }
  const needsSignIn = agents.filter(one => one.status === "needs-sign-in");
  if (needsSignIn.length > 0) {
    const first = needsSignIn[0]!;
    const cmd = first.signInCommand ?? first.binary;
    if (needsSignIn.length === 1) {
      return `${first.name} is installed — run \`${cmd}\` to start.`;
    }
    return `${needsSignIn.length} agents installed — sign in to ${first.name} (\`${cmd}\`) to start.`;
  }
  const install = AGENT_SETUP.claude.install ?? "npm install -g @anthropic-ai/claude-code";
  const signIn = AGENT_SETUP.claude.signIn ?? "claude auth login";
  return `No coding agent installed yet — run \`${install} && ${signIn}\` to start.`;
}

/**
 * Probe all 8 Tier-1 coding CLIs in parallel under a tight bounded timeout.
 * Never throws, never blocks startup, and never reads credential file contents.
 */
export async function detectFirstRunAgents(options: FirstRunDetectOptions = {}): Promise<FirstRunDetection> {
  const started = Date.now();
  const env = options.env ?? process.env;
  const home = options.home ?? env["HOME"] ?? homedir();
  const timeoutMs = options.timeoutMs ?? FIRST_RUN_DETECT_TIMEOUT_MS;
  const probe = options.probe ?? defaultProbe;
  const allowCliProbe = options.allowCliProbe ?? true;
  const resolveBinary = options.resolveBinary ?? resolveExecutable;
  const filePresent = options.filePresent ?? defaultFilePresent;
  const clock = options.clock ?? (() => new Date());

  const enrichedPath = enrichFirstRunPath(env, home, options.readDir);
  const probeEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) probeEnv[k] = v;
  }
  probeEnv["PATH"] = enrichedPath;
  probeEnv["HOME"] = home;

  const inspectOne = async (spec: Tier1Spec): Promise<FirstRunDetectedAgent> => {
    const setup = AGENT_SETUP[spec.id];
    const signInCommand = setup.signIn ?? (spec.id in ACP_AGENTS ? ACP_AGENTS[spec.id as AcpProviderId].signIn : null);
    const installCommand = setup.install;

    const candidates = [spec.binary, ...(spec.fallbackBinaries ?? [])];
    let executablePath: string | null = null;
    for (const candidate of candidates) {
      executablePath = resolveBinary(candidate, enrichedPath);
      if (executablePath !== null) break;
    }

    if (executablePath === null) {
      return {
        id: spec.id,
        name: spec.name,
        binary: spec.binary,
        executablePath: null,
        status: "not-installed",
        how: null,
        signInCommand: null,
        installCommand,
        recommended: false,
      };
    }

    if (hasApiKey(spec, home, env)) {
      return {
        id: spec.id,
        name: spec.name,
        binary: spec.binary,
        executablePath,
        status: "ready",
        how: spec.keyHow ?? "API key",
        signInCommand: null,
        installCommand: null,
        recommended: false,
      };
    }

    if (spec.authFiles !== undefined) {
      const files = spec.authFiles(home, env);
      if (files.some(file => filePresent(file))) {
        return {
          id: spec.id,
          name: spec.name,
          binary: spec.binary,
          executablePath,
          status: "ready",
          how: spec.authFileHow ?? "signed in",
          signInCommand: null,
          installCommand: null,
          recommended: false,
        };
      }
    }

    if (allowCliProbe && spec.cliProbe !== undefined) {
      const result = await within(
        probe(executablePath, spec.cliProbe.args, { timeoutMs, env: probeEnv }),
        timeoutMs,
        null,
      );
      if (result !== null) {
        const how = parseCliProbeReady(spec.cliProbe.mode, result, clock());
        if (how !== null) {
          return {
            id: spec.id,
            name: spec.name,
            binary: spec.binary,
            executablePath,
            status: "ready",
            how,
            signInCommand: null,
            installCommand: null,
            recommended: false,
          };
        }
      }
    }

    return {
      id: spec.id,
      name: spec.name,
      binary: spec.binary,
      executablePath,
      status: "needs-sign-in",
      how: null,
      signInCommand,
      installCommand: null,
      recommended: false,
    };
  };

  const rawAgents = await Promise.all(
    TIER1_SPECS.map(spec =>
      inspectOne(spec).catch((): FirstRunDetectedAgent => ({
        id: spec.id,
        name: spec.name,
        binary: spec.binary,
        executablePath: null,
        status: "not-installed",
        how: null,
        signInCommand: null,
        installCommand: AGENT_SETUP[spec.id].install,
        recommended: false,
      })),
    ),
  );

  const recommendedDefault = rawAgents.find(one => one.status === "ready")?.id ?? null;
  const agents = rawAgents.map(one => ({ ...one, recommended: one.id === recommendedDefault }));
  const readyAgents = agents.filter(one => one.status === "ready");
  const readinessSummary = buildReadinessSummary(agents);

  return {
    agents,
    readyAgents,
    recommendedDefault,
    readinessSummary,
    enrichedPath,
    checkedAt: clock().toISOString(),
    tookMs: Date.now() - started,
  };
}

/** Crisp, scannable CLI table for `toolroll up` and `toolroll doctor`. */
export function formatFirstRunAgentsTable(detection: FirstRunDetection): string[] {
  const lines: string[] = [`Agents: ${detection.readinessSummary}`];
  const ready = detection.agents.filter(one => one.status === "ready");
  const needsSignIn = detection.agents.filter(one => one.status === "needs-sign-in");
  const notInstalled = detection.agents.filter(one => one.status === "not-installed");

  for (const agent of ready) {
    const tag = agent.recommended ? "ready, default" : "ready";
    lines.push(`  ✓ ${agent.name} (${tag})`);
  }
  for (const agent of needsSignIn) {
    lines.push(`  ○ ${agent.name} (run: ${agent.signInCommand ?? agent.binary})`);
  }
  if (ready.length === 0 && needsSignIn.length === 0) {
    for (const agent of notInstalled.slice(0, 3)) {
      const cmd = agent.installCommand;
      lines.push(cmd !== null ? `  · ${agent.name} (install: ${cmd})` : `  · ${agent.name} (not installed)`);
    }
    if (notInstalled.length > 3) {
      lines.push(`  · Also supported: ${notInstalled.slice(3).map(one => one.name).join(", ")}`);
    }
  } else if (notInstalled.length > 0) {
    lines.push(`  · Not installed: ${notInstalled.map(one => one.name).join(", ")}`);
  }
  return lines;
}

/**
 * Auto-select the detected default agent when no model routing has been configured yet.
 * Uses `fillDefaultRouting` (`detected` door), so existing user choices are never overwritten.
 */
export function autoSelectFirstRunDefault(
  store: Store,
  detection: FirstRunDetection,
  now: Date = new Date(),
  acpModels: AcpOfferedModels = acpModelsHere(store),
): { selected: FirstRunAgentId | null; applied: boolean } {
  // The recommended agent first, then every other ready one in the table's order.
  const ready = (detection.agents ?? []).filter(one => one.status === "ready").map(one => one.id);
  const first = detection.recommendedDefault;
  return fillFirstDetected(store, first === null ? ready : [first, ...ready.filter(id => id !== first)], now, acpModels);
}

/**
 * Route models to the first of `picks` that can take them, through the `detected` door (fillDefaultRouting: existing
 * choices are never overwritten). Any of the 8: an ACP agent only onto a model it offered at a passing check here, so an
 * agent refused as `invalid` (no such model yet) passes to the next ready one; any other refusal (models already chosen,
 * no authority) stops, and nothing is written.
 */
export function fillFirstDetected(
  store: Store,
  picks: readonly FirstRunAgentId[],
  now: Date,
  acpModels: AcpOfferedModels = acpModelsHere(store),
): { selected: FirstRunAgentId | null; applied: boolean } {
  let selected: FirstRunAgentId | null = null;
  for (const pick of picks) {
    selected = pick;
    const res = fillDefaultRouting(store, pick, "toolroll", { kind: "detected" }, now, { acpModels });
    if (res.filled) return { selected: pick, applied: true };
    if (res.reason !== "invalid") break;
  }
  return { selected, applied: false };
}

/**
 * The agents the console's sign-in check may route a first task to when models were never chosen, in order: the one the
 * check already picked (Claude Code, else Codex), then each of the 8 first-run CLIs found signed in (an ACP agent:
 * installed and not signed out; it is routed only if it offered a model at a passing check, which fillDefaultRouting
 * decides, so the next candidate is tried after it).
 */
export function detectedFillPicks(detection: Pick<AgentDetection, "agents" | "firstTask">): FirstRunAgentId[] {
  const picks: FirstRunAgentId[] = [];
  const first = detection.firstTask;
  if (first !== null) {
    // The check picked an agent outside the 8: that choice stands, and nothing here routes over it.
    if (!(FIRST_RUN_TIER1_IDS as readonly string[]).includes(first)) return [];
    picks.push(first as FirstRunAgentId);
  }
  for (const id of FIRST_RUN_TIER1_IDS) {
    if (picks.includes(id)) continue;
    const seen = detection.agents.find(one => one.id === id);
    if (seen === undefined) continue;
    if (seen.state === "signed-in" || (id in ACP_AGENTS && seen.state === "unknown")) picks.push(id);
  }
  return picks;
}

/** The first of detectedFillPicks: the agent a first task goes to when every candidate can take it. */
export function detectedFillPick(detection: Pick<AgentDetection, "agents" | "firstTask">): FirstRunAgentId | null {
  return detectedFillPicks(detection)[0] ?? null;
}

type BrowserFirstRunAgentItem = {
  id: FirstRunAgentId;
  name: string;
  status: FirstRunAgentStatus;
  /** Whether it can take a task now: a checked ACP agent (Copilot, Kiro...) is ready though its state stays "unknown". */
  ready: boolean;
  recommended: boolean;
  how: string | null;
  command: string | null;
  /** The in-CLI step said in plain words beside the command (plainSignInOf), never part of what is run. */
  words?: string | null;
  /** Every fix in order (ProviderReadiness.fixes, src/preflight.ts) for an agent that isn't ready, from cached answers only. */
  fixes?: string[];
};

export type BrowserFirstRunAgentsSummary = {
  agents: BrowserFirstRunAgentItem[];
  recommendedDefault: FirstRunAgentId | null;
  summary: string;
};

const READY_CONNECTIONS = new Set<ProviderConnection["state"]>(["connected", "key-present", "key-works"]);

/**
 * Derive the browser onboarding payload purely from already-cached runtime detection
 * (`runtime.localAgents` / `runtime.localSignIn`) without spawning any probe on page render.
 */
export function browserFirstRunAgentsFromCache(
  localAgents: AgentDetection | null,
  localSignIn: { states: Record<"claude" | "codex", ProviderConnection["state"]> } | null,
  readiness: readonly AgentReadiness[] | null = null,
): BrowserFirstRunAgentsSummary | null {
  if (localAgents === null && localSignIn === null) return null;
  const snapshotById = new Map((readiness ?? []).map(one => [one.id, one] as const));
  const fixesById = new Map((readiness ?? []).map(one => [one.id, one.fixes] as const));
  const byId = new Map<string, DetectedAgent>();
  for (const agent of localAgents?.agents ?? []) byId.set(agent.id, agent);

  const raw: FirstRunDetectedAgent[] = TIER1_SPECS.map(spec => {
    const setup = AGENT_SETUP[spec.id];
    const signInCommand = setup.signIn ?? (spec.id in ACP_AGENTS ? ACP_AGENTS[spec.id as AcpProviderId].signIn : null);
    const installCommand = setup.install;
    const seen = byId.get(spec.id);

    let status: FirstRunAgentStatus = "not-installed";
    let how: string | null = null;

    if (seen !== undefined) {
      // Ready means it can take a task now: a checked ACP agent (Copilot, Kiro…) is, though its sign-in reads "unknown",
      // so every consumer (rows, summary, recommendation, the agent step) sees the same answer.
      if (seen.state === "signed-in" || seen.ready) {
        status = "ready";
        how = seen.how;
      } else if (seen.state === "signed-out" || seen.state === "unknown") {
        status = "needs-sign-in";
      }
    } else if (localSignIn !== null && (spec.id === "claude" || spec.id === "codex")) {
      const state = localSignIn.states[spec.id];
      if (READY_CONNECTIONS.has(state)) {
        status = "ready";
        how = state === "connected" ? (spec.id === "claude" ? "Claude account" : "ChatGPT account") : "API key";
      } else if (state !== "not-installed") {
        status = "needs-sign-in";
      }
    }

    // One answer everywhere: when the readiness snapshot knows this agent, its build-ready verdict decides the row.
    const verdict = snapshotById.get(spec.id);
    let ready = status === "ready" || seen?.ready === true;
    if (verdict !== undefined) {
      ready = verdict.ready;
      if (verdict.ready) status = "ready";
      else if (status === "ready") status = "needs-sign-in";
    }

    return {
      id: spec.id,
      name: spec.name,
      binary: spec.binary,
      executablePath: null,
      status,
      ready,
      how,
      signInCommand: status === "needs-sign-in" ? signInCommand : null,
      installCommand: status === "not-installed" ? installCommand : null,
      recommended: false,
    };
  });

  const recommendedDefault = raw.find(one => one.status === "ready")?.id ?? null;
  const agents = raw.map(one => ({ ...one, recommended: one.id === recommendedDefault }));
  return {
    agents: agents.map(one => ({
      id: one.id,
      name: one.name,
      status: one.status,
      ready: one.status === "ready" || one.ready === true,
      recommended: one.recommended,
      how: one.how,
      ...(one.ready !== true && one.status === "needs-sign-in" && plainSignInOf(one.id).words !== null ? { words: plainSignInOf(one.id).words } : {}),
      command: one.ready === true ? null : one.status === "needs-sign-in" ? (plainSignInOf(one.id).command ?? one.signInCommand) : one.status === "not-installed" ? one.installCommand : null,
      ...(one.status !== "ready" && one.ready !== true && (fixesById.get(one.id)?.length ?? 0) > 0 ? { fixes: [...fixesById.get(one.id)!] } : {}),
    })),
    recommendedDefault,
    summary: buildReadinessSummary(agents),
  };
}

/** One agent's cached build-readiness (preflight.ts readinessOf): sanitized, no raw paths, key or auth contents. */
export type AgentReadiness = { id: string; ready: boolean; fixes: string[] };

/**
 * The first-run agent step and the Lead line, decided from the stored readiness snapshot (not from the eight displayed
 * rows, not from routing): done when any agent can take a build now; Chat says the lead needs Claude Code or Codex
 * when those are not among them.
 */
export const LEAD_NEEDS_NOTE = "Lead chat needs Claude Code or Codex. Your other agents can still build.";
export function firstRunAgentDecision(readiness: readonly AgentReadiness[] | null): { signedIn: boolean; leadNote: string | null } {
  const ready = (readiness ?? []).filter(one => one.ready);
  const signedIn = ready.length > 0;
  return { signedIn, leadNote: signedIn && !ready.some(one => one.id === "claude" || one.id === "codex") ? LEAD_NEEDS_NOTE : null };
}

/**
 * Readiness per detected agent, computed in the background detection pass only (never on a page GET): the detected
 * list, a stat-only PATH look, saved key and auth-mode files, the store's saved facts. No agent command runs.
 */
/** Path facts from what the status worker already found: installed on the runner's PATH, or not at all. */
export const pathFactsFromDetection = (agent: DetectedAgent): PathFacts =>
  agent.state === "not-installed" ? { resolved: null, foundElsewhere: null } : { resolved: binaryOf(agent.id), foundElsewhere: null };

export function readinessSnapshot(
  agents: readonly DetectedAgent[],
  context: { store: Store; home: string; env?: NodeJS.ProcessEnv; localRunner?: string | undefined;
    /** Where each agent's command is. Default: looked up on disk (preflight.ts locateBinary). The console passes the status
     * worker's own answer (fromDetection) so it never stats or accesses a file itself (status-worker.slow.test.ts). */
    pathFacts?: (agent: DetectedAgent, env: NodeJS.ProcessEnv) => PathFacts },
): AgentReadiness[] {
  const baseEnv = context.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv, PATH: runnerPathOf({ env: baseEnv, home: context.home }) };
  const checked = acpCheckedHere(context.store, { env: baseEnv, home: context.home, ...(context.localRunner === undefined ? {} : { runner: context.localRunner }) });
  const models = acpModelsHere(context.store);
  const facts: AgentUseFacts = { acpModels: provider => checked(provider) ? models(provider) : null };
  const saved = (provider: KeyedProviderId): boolean => { try { return readProviderKey(provider, context.home) !== null; } catch { return false; } };
  const keyUsable = (provider: KeyedProviderId): boolean => saved(provider) || (provider === "gemini" ? (env["GEMINI_API_KEY"] ?? "") !== "" : OWN_KEY_ENV[provider].some(name => (env[name] ?? "") !== ""));
  return agents.map(agent => {
    const mode = readAuthModeStrict(agent.id, context.home);
    const found = readinessOf(agent, context.pathFacts !== undefined ? context.pathFacts(agent, env) : locateBinary(binaryOf(agent.id), env, context.home), {
      home: context.home, all: agents, facts, authMode: mode.ok ? mode.mode : "unreadable",
      ...(isKeyedProvider(agent.id) ? { keyUsable: keyUsable(agent.id) } : {}),
    });
    return { id: agent.id, ready: found.ready, fixes: found.ready ? [] : [...found.fixes] };
  });
}
