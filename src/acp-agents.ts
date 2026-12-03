/**
 * The coding agents Toolroll runs over the Agent Client Protocol
 * (docs/plans/acp-adapter.md). Each is its own provider id — readiness,
 * sign-in pauses, routing and spend stay per agent — but they share one
 * transport (acp-client.ts), and a row here is the only place an agent is
 * described.
 *
 * Nothing in a row is trusted to be true of the binary on this machine: an
 * agent runs only after its conformance check passed against that exact
 * binary (attestation), and the check is what proves the argv, the name it
 * gives in `initialize`, and the models it offers. Until then it is listed
 * and refused.
 */
import type { ProviderId } from "./contracts/provider.js";

export const ACP_PROVIDER_IDS = ["opencode", "cursor", "cline", "qwen", "goose", "antigravity", "grok", "copilot", "kiro", "amp", "droid"] as const satisfies readonly ProviderId[];
export type AcpProviderId = (typeof ACP_PROVIDER_IDS)[number];

/** The providers with their own adapter (not an ACP agent): the keyed ones and Pi. */
export type NativeProviderId = Exclude<ProviderId, AcpProviderId>;
/** The providers with their own adapter and a key Toolroll can hold: everything but an ACP agent and Pi (which signs in
 * its own way, in its own folder). */
export type KeyedProviderId = Exclude<NativeProviderId, "pi">;

export type AcpAgent = {
  /** How people know it. */
  name: string;
  /** The command looked up on PATH. */
  binary: string;
  /** What starts its ACP server on stdio. */
  argv: readonly string[];
  /** Optional ACP `authenticate` methodId to run after `initialize` (e.g. `"oauth-personal"` for Antigravity ACP). */
  authMethod?: string;
  /** What the operator runs to sign in. */
  signIn: string;
  /** Folders under the home directory that hold its own configuration and sign-in (fenced like other agents' homes). */
  home: readonly string[];
  /** What still reaches a run beside the brief: its own configuration surfaces, in words. */
  configSurface: readonly string[];
};

export const ACP_AGENTS: Readonly<Record<AcpProviderId, AcpAgent>> = {
  opencode: {
    name: "OpenCode",
    binary: "opencode",
    // --pure: "run without external plugins" (opencode 1.18 `acp --help`).
    argv: ["acp", "--pure"],
    signIn: "opencode auth login",
    home: [".config/opencode", ".local/share/opencode"],
    configSurface: ["~/.config/opencode (models, providers, permissions)", "repository AGENTS.md and opencode.json", "its own sign-ins (opencode auth login)"],
  },
  cursor: {
    name: "Cursor",
    binary: "cursor-agent",
    argv: ["acp"],
    signIn: "cursor-agent login",
    home: [".cursor"],
    configSurface: ["~/.cursor (rules, MCP servers)", "repository .cursor/rules and AGENTS.md", "its own sign-in"],
  },
  cline: {
    name: "Cline",
    binary: "cline",
    argv: ["--acp"],
    signIn: "cline auth",
    home: [".cline"],
    configSurface: ["~/.cline (settings, MCP servers)", "repository .clinerules", "its own sign-in"],
  },
  qwen: {
    name: "Qwen Code",
    binary: "qwen",
    argv: ["--acp"],
    signIn: "qwen (then /auth)",
    home: [".qwen"],
    configSurface: ["~/.qwen/settings.json (MCP servers, model settings)", "QWEN.md (global and repository)", "its own sign-in"],
  },
  goose: {
    name: "Goose",
    binary: "goose",
    argv: ["acp"],
    signIn: "goose configure",
    home: [".config/goose"],
    configSurface: ["~/.config/goose (providers, extensions)", "repository .goosehints", "its own sign-in"],
  },
  antigravity: {
    // Gemini is what people choose; Antigravity (`agy`) is the CLI that runs it, named only to install or run it.
    name: "Gemini",
    binary: "agy",
    argv: ["acp"],
    authMethod: "oauth-personal",
    signIn: "agy acp --login",
    home: [".gemini"],
    configSurface: [
      "~/.gemini (Antigravity login, rules, skills, MCP servers)",
      "repository GEMINI.md and AGENTS.md",
      "its own Google account sign-in (agy acp --login)",
    ],
  },
  grok: {
    name: "Grok Build",
    binary: "grok",
    argv: ["agent", "stdio"],
    signIn: "grok login",
    home: [".grok"],
    configSurface: [
      "~/.grok (config.toml, MCP servers, plugins, hooks, skills)",
      "repository AGENTS.md",
      "its own xAI sign-in (grok login)",
    ],
  },
  copilot: {
    name: "GitHub Copilot",
    binary: "copilot",
    argv: ["--acp"],
    signIn: "copilot (then /login)",
    home: [".copilot"],
    configSurface: [
      "~/.copilot (config.json, MCP servers, hooks, skills)",
      "repository .github/copilot-instructions.md and AGENTS.md",
      "its own GitHub sign-in (copilot, then /login)",
    ],
  },
  kiro: {
    name: "Kiro CLI",
    binary: "kiro-cli",
    argv: ["acp"],
    signIn: "kiro-cli login",
    home: [".kiro"],
    configSurface: [
      "~/.kiro (settings, MCP servers, steering)",
      "repository .kiro and AGENTS.md",
      "its own Kiro sign-in (kiro-cli login)",
    ],
  },
  amp: {
    name: "Amp",
    binary: "amp-acp",
    argv: [],
    signIn: "amp login",
    home: [".config/amp", ".local/share/amp"],
    configSurface: [
      "~/.config/amp (settings.json, MCP servers)",
      "repository AGENTS.md",
      "its own Amp sign-in (amp login)",
    ],
  },
  droid: {
    name: "Factory Droid",
    binary: "droid",
    argv: ["exec", "--output-format", "acp-daemon"],
    signIn: "droid",
    home: [".factory"],
    configSurface: [
      "~/.factory (settings.json, MCP servers, droids)",
      "repository AGENTS.md",
      "its own Factory sign-in (droid)",
    ],
  },
};

const ACP = new Set<string>(ACP_PROVIDER_IDS);

/** Pi (docs/every-agent-plan.md step 6): its own adapter (pi-build.ts), not ACP, and like an ACP agent it signs in its
 * own way, in its own folder (`~/.pi/agent`), so Toolroll keeps no key for it. */
export const PI_AGENT = { name: "Pi", binary: "pi", signIn: "pi, then /login", home: [".pi"] } as const;

/** Whether an agent builds and repairs only (an ACP agent, Pi): it runs with full access inside the fence and asks
 * nothing, so it can't be held to read-only work (planning, research) or a reviewer's isolation. */
export function buildsOnly(provider: string): provider is AcpProviderId | "pi" {
  return ACP.has(provider) || provider === "pi";
}

/** An agent that signs in its own way (an ACP agent, Pi): its name and what the operator runs to sign in. */
export function ownSignInOf(provider: Exclude<ProviderId, KeyedProviderId>): { name: string; signIn: string } {
  return provider === "pi" ? PI_AGENT : ACP_AGENTS[provider];
}

export function isAcpProvider(provider: string): provider is AcpProviderId {
  return ACP.has(provider);
}

/** Whether a profile (or anything carrying a provider) is an ACP agent's: narrows the union. */
export function isAcpProfile<P extends { provider: string }>(profile: P): profile is Extract<P, { provider: AcpProviderId }> {
  return ACP.has(profile.provider);
}

/** Whether a profile can only run with full access inside the OS fence (an ACP agent's, Pi's, which ask nothing before
 * they act): nothing narrower exists for it. */
export function fullAccessProfile<P extends { provider: string }>(profile: P): profile is Extract<P, { provider: AcpProviderId | "pi" }> {
  return ACP.has(profile.provider) || profile.provider === "pi";
}

export function isKeyedProvider(provider: ProviderId): provider is KeyedProviderId {
  return !ACP.has(provider) && provider !== "pi";
}

/** Build a per-provider record whose ACP entries all come from one function of the agent's row. */
export function withAcp<K extends NativeProviderId, V>(keyed: Record<K, V>, acp: (agent: AcpAgent, provider: AcpProviderId) => V): Record<K | AcpProviderId, V> {
  const out = { ...keyed } as Record<K | AcpProviderId, V>;
  for (const provider of ACP_PROVIDER_IDS) out[provider] = acp(ACP_AGENTS[provider], provider);
  return out;
}
