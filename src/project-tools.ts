/**
 * Project tools (v80): the MCP servers one project's builds may use.
 *
 * A project's list REPLACES everything else a build could load: the
 * operator's global Claude and Codex MCP servers, plugins' servers and a
 * repository's own `.mcp.json` are all shut out, and each build gets
 * exactly the servers its project lists — sealed at approval, so a tool
 * added later reaches only work approved after it, while a tool removed
 * leaves every build at once. A Direct Chat turn gets the same servers through the same path, held to the project's
 * list as it is at that turn (prepareChatTools). Reviewers and the lead chat never get tools.
 *
 * Secret values (API keys, tokens, any env value) never enter the
 * database, a chat, a card or a log: they live in the operating system's
 * keychain (tool-secret-store.ts) or, where there is none, in one 0600 file
 * per tool in `tool-secrets` beside the database (files kept before under
 * ~/.toolroll/tool-secrets/, or an older name's, move in on first use).
 * They are written only from the console's password-gated screen, read when a
 * run starts, and reach only that run's tool broker (tool-broker.ts), which
 * gives them to the project's server processes and sign-in headers — never to
 * the agent. A tool connected by signing in gives a run only an access token
 * of its own (oauth-run-token.ts).
 */
import { launchStorage, storageRefusalOf, type ProtectedStorage } from "./protected-storage.js";
import { personEnv } from "./program-folders.js";
import { inReadOnlyRequest } from "./read-only-request.js";
import { toolRefusal } from "./policy.js";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { isProtectedEnvName } from "./protected-storage.js";
import { isLeadTokenEnvName } from "./names.js";
import { readdirSync, chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scanForSecrets } from "./evidence.js";
import { recordDirectChatTools, Store, type ToolActionInfo } from "./store.js";
import { namedPath } from "./names.js";
import { mintLaunch } from "./computer-use/service.js";
import { connectedPeer } from "./computer-use/native.js";
import { callConsole, consolePeer } from "./computer-use/transport.js";
import { startToolBroker, type BuiltinTool, type BrokerOptions, type ToolBroker } from "./tool-broker.js";
import { buildCacheFolder, fenceFor, linuxFenceAvailable, macosFenceAvailable, runFolders, type FenceMethod, type LaunchFence, type NetworkFence } from "./agent-fence.js";
import { GUARD_REFUSAL } from "./toolroll-guard.js";
import { confined, ContainmentRefusal } from "./exec.js";
import { poolRootOf } from "./worktree.js";
import type { ProviderId } from "./contracts/provider.js";
import { isAcpProvider } from "./acp-agents.js";
import { PI_TOOLS_ENV } from "./pi-tools-extension.js";
import type { AcpMcpOffer } from "./acp-client.js";
import { SecretLockBusy, SecretStoreError, asyncBackend, destroyOwnFile, prepareSecretFolder, registerSecretFolder, pathIn, readOwnFile, readSealed, readSealedAsync, removeValue, removeValueAsync, secretBackend, secretFolder, secretStorage, serviceOf, withSecretLock, withSecretLockAsync, writeOwnFile, writeSealed, writeSealedAsync, type SecretBackend, type SecretFolder, type SecretItem, type SecretStoreKind } from "./tool-secret-store.js";
import { ACCESS, GRANTED, REFRESH, RenewalLate, mintRunToken, mintsRunTokens, oneAtATime, revokeAccessToken, runScope, scopeList, signedIn, withinDeadline } from "./oauth-run-token.js";
import { HEADER_NAME, SECRET_NAME, TOOL_NAME as NAME, TOOL_SPEC_LIMITS as LIMITS, readToolSpec, type ToolSecret, type ToolSpec } from "./contracts/integration-metadata.js";
import { canonicalJson } from "./canonical-json.js";
import { chromeLaunchArgs, playwrightMcpEnv } from "./chrome-launch.js";

import { KEY_REFUSED, normalizeCheck, SIGN_IN_NEXT, type ConnectionState } from "./tool-connection.js";
export { toolStanding } from "./tool-connection.js";
export type { ToolSecret, ToolSpec };

export type ToolTest = {
  connection?: ConnectionState;
  lastSuccessAt?: string;
  renewalFailedAt?: string;
  at: string; ok: boolean; tools: string[]; problem: string | null;
  /** Of its tools, those that say they only read (`readOnlyHint`). Missing: last tested before these were kept. */
  reads?: string[] };

export type ProjectTool = {
  id: number;
  repo: string;
  name: string;
  spec: ToolSpec;
  digest: string;
  source: string;
  createdAt: string;
  createdBy: string;
  lastTest: ToolTest | null;
};

/** A tool resolved for one launch: its spec and the secret values it gets. */
export type ResolvedTool = { spec: ToolSpec; digest: string; values: Record<string, string> };

/** Env names a tool may never claim: the process's own plumbing, every
 * provider credential, and anything that changes how a program or its
 * interpreter loads (a secret's value must stay data, never code). */
const RESERVED_ENV_NAMES = new Set(["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "TMPDIR", "TERM", "PWD", "IFS", "ENV", "BASH_ENV", "PS4", "PROMPT_COMMAND",
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NPM_CONFIG_PREFIX", "NPM_CONFIG_USERCONFIG", "GCONV_PATH", "SSL_CERT_FILE", "SSL_CERT_DIR",
  "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS",
  "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "MCP_TIMEOUT"]);
const RESERVED_ENV_PREFIX = /^(LD_|DYLD_|PYTHON|PERL5|PERLLIB|RUBY|GIT_|NODE_|NPM_CONFIG_|BUN_|DENO_|UV_|PIP_|LC_|XDG_|CLAUDE_|CODEX_|ANTHROPIC_|OPENAI_)/;
const RESERVED_ENV = { has: (name: string): boolean => RESERVED_ENV_NAMES.has(name) || RESERVED_ENV_PREFIX.test(name) };

/** Common servers, pinned to exact versions: the lead suggests from here first. */
export const TOOL_CATALOG: readonly (ToolSpec & { label: string })[] = [
  { label: "Playwright", name: "playwright", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@0.0.82", "--headless", "--isolated"], url: null, secrets: [], bearer: null, headerSecrets: {},
    about: "Drives a real browser to open pages, click through them and take screenshots." },
  { label: "Chrome DevTools", name: "chrome-devtools", transport: "stdio", command: "npx", args: ["-y", "chrome-devtools-mcp@1.10.1", "--headless", "--isolated", ...chromeLaunchArgs([], { ephemeral: true }).map(arg => `--chrome-arg=${arg}`)], url: null, secrets: [], bearer: null, headerSecrets: {},
    about: "Inspects pages in Chrome: console errors, network requests and performance." },
  { label: "Context7", name: "context7", transport: "stdio", command: "npx", args: ["-y", "@upstash/context7-mcp@4.1.1"], url: null, secrets: [{ name: "CONTEXT7_API_KEY", optional: true }], bearer: null, headerSecrets: {},
    about: "Looks up current documentation for libraries and frameworks." },
  { label: "shadcn/ui", name: "shadcn", transport: "stdio", command: "npx", args: ["-y", "shadcn@4.21.0", "mcp"], url: null, secrets: [], bearer: null, headerSecrets: {},
    about: "Browses and adds shadcn/ui components." },
  { label: "GitHub", name: "github", transport: "http", command: null, args: [], url: "https://api.githubcopilot.com/mcp/", secrets: [{ name: "GITHUB_TOKEN", optional: false }], bearer: "GITHUB_TOKEN", headerSecrets: {},
    about: "Reads and manages GitHub issues, pull requests and code." },
  { label: "Sentry", name: "sentry", transport: "stdio", command: "npx", args: ["-y", "@sentry/mcp-server@0.39.0"], url: null, secrets: [{ name: "SENTRY_ACCESS_TOKEN", optional: false }], bearer: null, headerSecrets: {},
    about: "Reads Sentry issues and errors." },
  { label: "Supabase (read-only)", name: "supabase", transport: "stdio", command: "npx", args: ["-y", "@supabase/mcp-server-supabase@0.13.0", "--read-only"], url: null, secrets: [{ name: "SUPABASE_ACCESS_TOKEN", optional: false }], bearer: null, headerSecrets: {},
    about: "Reads Supabase tables and schema, without changing anything." },
  // Figma's Dev Mode server, run by its desktop app on this computer and signed in as the app is: no key.
  { label: "Figma (desktop app)", name: "figma-desktop", transport: "http", command: null, args: [], url: "http://127.0.0.1:3845/mcp", secrets: [], bearer: null, headerSecrets: {},
    about: "Code, images, variables and metadata from what you select in the Figma desktop app." },
  { label: "Grok Bot", name: "grokbot", transport: "stdio", command: "npx", args: ["-y", "grokbot-mcp@0.5.1"], url: null, secrets: [], bearer: null, headerSecrets: {},
    about: "Briefs and coordinates your Grok Bot workforce using your Grok Bot desktop app or grokbot login." },
];

/**
 * Apps that serve their own MCP on this computer: Connect adds them like a
 * common tool (`connect` is its one line of how), a test that can't reach one
 * says why (`offline`), and research may read what `reads` names (see
 * readsOnly in mcp-connect.ts). The only loopback address research reaches.
 */
export type LocalApp = { tool: string; connect: string; offline: string; reads: readonly string[] };
export const LOCAL_APPS: readonly LocalApp[] = [
  { tool: "figma-desktop", connect: "Open the Figma desktop app, turn on the Dev Mode MCP server in Preferences, then Connect.",
    offline: "The Figma desktop app isn't running, or its Dev Mode MCP server is off. Open Figma and turn the server on in Preferences.",
    reads: ["code", "image", "screenshot", "variable", "defs", "metadata", "design", "context", "connect", "map", "figjam"] },
];
/** The local app a project's tool is, when it is one exactly as listed (same name and address). */
export function localAppOf(spec: Pick<ToolSpec, "name" | "url">): LocalApp | null {
  const app = LOCAL_APPS.find(one => one.tool === spec.name);
  return app !== undefined && spec.url !== null && spec.url === catalogTool(app.tool)?.url ? app : null;
}

export function catalogTool(id: string): (ToolSpec & { label: string }) | null {
  return TOOL_CATALOG.find(one => one.name === id) ?? null;
}

/** What a build is held to: how the server starts and which secrets it names — never their values or its description. */
export function toolDigest(spec: ToolSpec): string {
  const { about: _about, ...terms } = spec;
  return createHash("sha256").update(`standing-orders:tool:v1:${canonicalJson(terms)}`, "utf8").digest("hex").slice(0, 32);
}

const str = (value: unknown, cap: number, what: string): string => {
  if (typeof value !== "string" || value.trim() === "" || value.length > cap) throw new Error(`${what} is required, up to ${cap} characters.`);
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error(`${what} cannot contain control characters.`);
  return value.trim();
};

/**
 * A tool definition from any source (catalog, console form, the lead, an import, a saved row), checked whole and made
 * the spec its schema (src/contracts/integration-metadata.ts) says. Throws in plain words.
 */
export function validateToolSpec(input: Record<string, unknown>): ToolSpec {
  const name = str(input["name"], LIMITS.name, "A short name").toLowerCase();
  if (name === "computer-use") throw new Error("Toolroll reserves this name for computer use.");
  if (!NAME.test(name)) throw new Error(`The name is lowercase letters, numbers, - and _ (up to ${LIMITS.name}), starting with a letter or number.`);
  const transport = input["transport"] === "http" ? "http" : input["transport"] === "stdio" || input["transport"] === undefined ? "stdio" : null;
  if (transport === null) throw new Error("A tool runs as a local program or at a web address.");
  const secretsIn = Array.isArray(input["secrets"]) ? input["secrets"] : [];
  if (secretsIn.length > LIMITS.secrets) throw new Error(`A tool can name up to ${LIMITS.secrets} secrets.`);
  const secrets: ToolSecret[] = [];
  for (const one of secretsIn) {
    const entry = typeof one === "string" ? { name: one, optional: false } : one as Record<string, unknown>;
    const secretName = typeof entry["name"] === "string" ? entry["name"] : "";
    if (!SECRET_NAME.test(secretName)) throw new Error("Secret names are UPPER_CASE letters, numbers and _.");
    if (RESERVED_ENV.has(secretName)) throw new Error(`${secretName} is reserved; choose another secret name.`);
    if (secrets.some(s => s.name === secretName)) continue;
    secrets.push({ name: secretName, optional: entry["optional"] === true });
  }
  let command: string | null = null, args: string[] = [], url: string | null = null, bearer: string | null = null;
  const headerSecrets: Record<string, string> = {};
  if (transport === "stdio") {
    command = str(input["command"], LIMITS.command, "The command");
    const argsIn = input["args"] === undefined ? [] : input["args"];
    if (!Array.isArray(argsIn) || argsIn.length > LIMITS.args || argsIn.some(arg => typeof arg !== "string" || arg.length > LIMITS.arg || /[\u0000-\u001f\u007f]/.test(arg))) throw new Error(`Arguments are up to ${LIMITS.args} plain words.`);
    args = argsIn as string[];
  } else {
    url = str(input["url"], LIMITS.url, "The address");
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error("The address is not a web address."); }
    const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && local)) throw new Error("A web tool needs an https address.");
    if (parsed.username !== "" || parsed.password !== "") throw new Error("Put credentials in a secret, not in the address.");
    if (input["bearer"] != null) {
      if (typeof input["bearer"] !== "string" || !secrets.some(s => s.name === input["bearer"])) throw new Error("The sign-in token must be one of the tool's secrets.");
      bearer = input["bearer"];
    }
    const headersIn = (input["headerSecrets"] ?? {}) as Record<string, unknown>;
    for (const [header, secret] of Object.entries(headersIn)) {
      if (!HEADER_NAME.test(header) || typeof secret !== "string" || !secrets.some(s => s.name === secret)) throw new Error("Each header must name one of the tool's secrets.");
      if (header.toLowerCase() === "authorization" && bearer !== null) throw new Error("Use either a sign-in token or an Authorization header, not both.");
      headerSecrets[header] = secret;
    }
  }
  const about = typeof input["about"] === "string" && input["about"].trim() !== "" ? input["about"].trim().slice(0, LIMITS.about)
    : TOOL_CATALOG.find(one => one.name === name)?.about
      ?? (transport === "http" ? `Tools from ${new URL(url!).hostname}.` : `Tools from ${programName(command!, args)}.`);
  const spec: ToolSpec = { name, transport, command, args, url, secrets, bearer, headerSecrets, about };
  // Values belong in the secret store; a key typed into a command, argument or address is refused.
  if (scanForSecrets([command ?? "", ...args, url ?? "", about].join("\n")).length > 0) throw new Error("That looks like a key or token in the tool's settings. Name it as a secret instead; its value is set on the secure Tools screen.");
  const checked = readToolSpec(spec);
  if (!checked.ok) throw new Error(`That tool is not valid: ${checked.issues.map(issue => issue.line).join("; ")}`);
  return checked.value;
}

/** What a local tool is, in a word: the package a runner like npx starts, else the program's own name. */
function programName(command: string, args: readonly string[]): string {
  const base = command.split(/[\\/]/).pop() ?? command;
  const runner = ["npx", "bunx", "uvx", "pnpx", "pipx"].includes(base);
  const target = runner ? args.find(arg => !arg.startsWith("-")) : undefined;
  return target === undefined ? base : target.replace(/@[^@/]*$/, "") || target;
}

/** How the tool starts, in one line a person can check. Never a secret value. */
export function toolCommandLine(spec: ToolSpec): string {
  if (spec.transport === "http") return `${spec.url}${spec.bearer === null ? "" : ` (signs in with ${spec.bearer})`}`;
  return [spec.command, ...spec.args].map(part => /^[A-Za-z0-9@%+=:,./_-]+$/.test(part ?? "") ? part : JSON.stringify(part)).join(" ");
}

// ---- secrets -----------------------------------------------------------------

/**
 * Where tool secrets were kept before (an existing ~/.toolroll/tool-secrets, or an older name's), read once when
 * Toolroll starts so their files move in on first use. Never where new secrets go.
 */
export function legacyToolSecretsDir(home: string = homedir()): string | null {
  const found = namedPath(home, ["tool-secrets"], { dot: true });
  return existsSync(found) ? found : null;
}

/** Commands that can start builds or serve the console: Toolroll's folder for secrets is made before any build runs. */
export const SECRETS_FIRST: ReadonlySet<string> = new Set(["serve", "up", "daemon", "watch", "worker", "tick", "build", "run", "reconcile", "bridge"]);

/**
 * Toolroll's folder for the secrets it holds, beside `databaseFile`, checked against the sealing key the database
 * recorded: made now when `eager` (a command that can start builds), else the first time a secret is used.
 * A folder that can't be used is said in Settings and `toolroll integrations`; every secret is refused until then.
 */
export function startToolSecrets(store: Pick<Store, "toolSecretKeyDigest" | "swapToolSecretKeyDigest" | "toolSecretLegacyDir">, databaseFile: string, clock: () => Date, options: { eager: boolean }): void {
  const anchor = { read: () => store.toolSecretKeyDigest(), swap: (expected: string | null, next: string) => store.swapToolSecretKeyDigest(expected, next, clock()) };
  // The old folder is found once, at the first start of a command that can start builds (so before any build ran), then
  // read from the record.
  const state = dirname(databaseFile), legacy = store.toolSecretLegacyDir(() => legacyToolSecretsDir(), clock(), { record: options.eager });
  if (options.eager) prepareSecretFolder(state, anchor, { standing: true, legacy });
  else registerSecretFolder(state, anchor, { legacy });
}

/** Toolroll's folder for secrets (tool-secret-store.ts): beside the database Toolroll started with, or a test's `state`. */
export function toolSecretsDir(state?: string): string {
  return secretFolder(state).dir;
}

const repoHash = (repo: string) => createHash("sha256").update(repo).digest("hex").slice(0, 16);
const toolName = (tool: string) => { if (!NAME.test(tool)) throw new Error("Choose a tool by its name."); return tool; };
/** A tool's own file in the folder: its secrets where there's no keychain, or the names of those set. */
const toolFile = (folder: SecretFolder, repo: string, tool: string, suffix: string, make = false) => pathIn(folder.dir, [repoHash(repo), `${toolName(tool)}${suffix}`], { make });
/** The same tool's file where secrets were kept before Toolroll's folder; null when there was none. */
const legacyFile = (folder: SecretFolder, repo: string, tool: string) => folder.legacy === null ? null : pathIn(folder.legacy, [repoHash(repo), `${toolName(tool)}.json`]);

/** A tool's keychain item: this Toolroll's folder and the project, hashed, and the tool's name. Never a secret. */
const secretItem = (folder: SecretFolder, repo: string, tool: string): SecretItem => ({ service: serviceOf(folder), account: `${repoHash(repo)}.${toolName(tool)}` });

const secretValues = (parsed: unknown): Record<string, string> => parsed === null || typeof parsed !== "object" || Array.isArray(parsed) ? {}
  : Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, string] => SECRET_NAME.test(entry[0]) && typeof entry[1] === "string"));
const parsedValues = (text: string): Record<string, string> => {
  try { return secretValues(JSON.parse(text)); } catch { throw new SecretStoreError("A tool's stored secrets are damaged."); }
};

/** A secrets file (owner-only, never through a link); null when there is none. */
function readSecretFile(file: string): Record<string, string> | null {
  const text = readOwnFile(file);
  return text === null ? null : parsedValues(text);
}

/** What the current store holds for a tool: its keychain item, or (no keychain) its file in Toolroll's folder; null when nothing. */
function readStored(backend: SecretBackend | null, folder: SecretFolder, repo: string, tool: string): Record<string, string> | null {
  if (backend === null) return readSecretFile(toolFile(folder, repo, tool, ".json"));
  const text = readSealed(backend, folder, secretItem(folder, repo, tool));
  return text === null ? null : parsedValues(text);
}

function writeStored(backend: SecretBackend | null, folder: SecretFolder, repo: string, tool: string, values: Record<string, string>, options: { create?: boolean } = {}): "ok" | "exists" {
  if (backend !== null) {
    const item = secretItem(folder, repo, tool);
    if (Object.keys(values).length === 0) { removeValue(backend, item); return "ok"; }
    return writeSealed(backend, folder, item, JSON.stringify(values), options);
  }
  const file = toolFile(folder, repo, tool, ".json", true);
  if (Object.keys(values).length === 0) destroyOwnFile(file);
  else writeOwnFile(file, JSON.stringify(values));
  return "ok";
}

/** One change to a tool's secrets at a time, across Toolroll's processes, re-entrant within one. */
const withToolLock = <T>(folder: SecretFolder, repo: string, tool: string, work: () => T): T => withSecretLock(folder, `${repoHash(repo)}.${toolName(tool)}`, work);

/** The names of a tool's secrets that have a value, kept beside them so a page never reads a value to say so. */
function writeNames(folder: SecretFolder, repo: string, tool: string, names: readonly string[]): void {
  const file = toolFile(folder, repo, tool, ".names.json", true);
  if (names.length === 0) rmSync(file, { force: true });
  else writeOwnFile(file, JSON.stringify([...names].sort()));
}

/**
 * A tool's secrets moved into the current store from where they were kept before — the old home folder, or (now that
 * there is a keychain) its file in Toolroll's folder — the first time they are used: stored, read back and compared,
 * and only then is the file destroyed. What the store already holds (an earlier move, or a change since) wins over
 * the file. A failure leaves the file as it was, and says so.
 */
function moveIn(backend: SecretBackend | null, folder: SecretFolder, repo: string, tool: string): void {
  const sources = [legacyFile(folder, repo, tool), backend === null ? null : toolFile(folder, repo, tool, ".json")].filter((one): one is string => one !== null && existsSync(one));
  if (sources.length === 0) return;
  withToolLock(folder, repo, tool, () => {
    for (const file of sources) {
      // Damaged, a link, or not plainly Toolroll's: kept as it is, and never used.
      let values: Record<string, string> | null;
      try { values = readSecretFile(file); } catch { values = null; }
      if (values === null) continue;
      if (Object.keys(values).length > 0 && readStored(backend, folder, repo, tool) === null) {
        if (writeStored(backend, folder, repo, tool, values, { create: true }) === "ok") {
          let back: Record<string, string> | null = null;
          try { back = readStored(backend, folder, repo, tool); } catch { back = null; }
          if (back === null || JSON.stringify(back) !== JSON.stringify(values)) {
            try { if (backend !== null) removeValue(backend, secretItem(folder, repo, tool)); } catch { /* the file stays the copy that counts */ }
            throw new SecretStoreError("A tool's secrets couldn't be moved to the keychain; they stay in their file until they can.");
          }
        }
      }
      const kept = readStored(backend, folder, repo, tool) ?? {};
      writeNames(folder, repo, tool, Object.keys(kept));
      destroyOwnFile(file);
    }
  });
}

/** A tool's secret values. Read only to test it, change it or start a run: a page reads which are set (secretsSetFor). */
export function readToolSecrets(repo: string, tool: string, state?: string): Record<string, string> {
  const folder = secretFolder(state);
  const backend = secretBackend();
  // A page visit moves nothing (docs/plans/get-side-effects.md): it reads the store, else the file not yet moved in.
  if (inReadOnlyRequest()) {
    const stored = readStored(backend, folder, repo, tool);
    if (stored !== null) return stored;
    for (const file of [legacyFile(folder, repo, tool), backend === null ? null : toolFile(folder, repo, tool, ".json")]) {
      if (file === null || !existsSync(file)) continue;
      try { const values = readSecretFile(file); if (values !== null) return values; } catch { /* kept as it is, and never used */ }
    }
    return {};
  }
  moveIn(backend, folder, repo, tool);
  return readStored(backend, folder, repo, tool) ?? {};
}

/** Set (or, with an empty value, clear) one secret of one tool. */
export function setToolSecret(repo: string, tool: string, name: string, value: string, state?: string): void {
  setToolSecrets(repo, tool, { [name]: value }, state);
}

/** Set (or, with empty values, clear) some secrets of one tool, in one change. */
export function setToolSecrets(repo: string, tool: string, values: Record<string, string>, state?: string): void {
  checkedValues(values);
  const folder = secretFolder(state);
  withToolLock(folder, repo, tool, () => {
    const current = changedBy(readToolSecrets(repo, tool, state), values);
    writeStored(secretBackend(), folder, repo, tool, current);
    writeNames(folder, repo, tool, Object.keys(current));
  });
}

const checkedValues = (values: Record<string, string>) => {
  for (const [name, value] of Object.entries(values)) {
    if (!SECRET_NAME.test(name) || RESERVED_ENV.has(name)) throw new Error("Choose one of the tool's secrets.");
    if (value.length > 8_192 || /[\u0000\r\n]/.test(value)) throw new Error("A secret is one line, up to 8,192 characters.");
  }
};
/** `current` with `values` set, an empty one cleared. */
const changedBy = (current: Record<string, string>, values: Record<string, string>) => {
  for (const [name, value] of Object.entries(values)) {
    if (value === "") delete current[name];
    else current[name] = value;
  }
  return current;
};

/** The longest a sign-in's save may take, the tool's lock and the keychain together, before it counts as failed. */
export const SECRET_SAVE_MS = 10_000;

/**
 * setToolSecrets for a sign-in's renewal or connection, without holding the event loop: the keychain's program runs
 * asynchronously, and the whole save (the tool's lock, the read and the write) is cut off within `timeoutMs`, failing
 * with SecretStoreError. `expectRefresh`: saved only while the stored refresh token is still that one, the one this
 * renewal spent; when a reconnection (or another renewal) has replaced or cleared it since, nothing is saved
 * ("superseded"). Read and write happen under the one lock, so nothing can change it in between.
 */
export async function setToolSecretsAsync(repo: string, tool: string, values: Record<string, string>, state?: string,
  options: { expectRefresh?: string; timeoutMs?: number; acceptSave?: () => "save" | "restore" | "remove"; connected?: () => boolean } = {}): Promise<"saved" | "superseded"> {
  checkedValues(values);
  const folder = secretFolder(state);
  const backend = secretBackend();
  const timeoutMs = options.timeoutMs ?? SECRET_SAVE_MS;
  // Files kept before the keychain are moved in first, as a read does (nothing to do, and no lock, when there are none).
  moveIn(backend, folder, repo, tool);
  const signal = AbortSignal.timeout(timeoutMs);
  const store = backend === null ? null : asyncBackend(backend, signal);
  const item = secretItem(folder, repo, tool);
  return withSecretLockAsync(folder, `${repoHash(repo)}.${toolName(tool)}`, async () => {
    let current: Record<string, string>;
    if (store === null) current = readSecretFile(toolFile(folder, repo, tool, ".json")) ?? {};
    else { const text = await readSealedAsync(store, folder, item); current = text === null ? {} : parsedValues(text); }
    if (options.expectRefresh !== undefined && (current[REFRESH] ?? "") !== options.expectRefresh) return "superseded" as const;
    const next = changedBy({ ...current }, values);
    const write = async (held: typeof store, kept: Record<string, string>) => {
      if (held === null) writeStored(null, folder, repo, tool, kept);
      else if (Object.keys(kept).length === 0) await removeValueAsync(held, item);
      else await writeSealedAsync(held, folder, item, JSON.stringify(kept));
    };
    await write(store, next);
    // A disconnect can win while the keychain writes. Roll back under this same lock,
    // before another connection can put a replacement in this slot. A sign-in that was only given up keeps the one before it.
    let verdict: "save" | "restore" | "remove" = options.connected ? "restore" : "remove";
    try {
      writeNames(folder, repo, tool, Object.keys(next));
      verdict = options.acceptSave?.() ?? "save";
      return verdict === "save" ? "saved" as const : "superseded" as const;
    } finally {
      if (verdict !== "save" && options.acceptSave) {
        const undo = async (kept: Record<string, string>) => {
          await write(backend && asyncBackend(backend, AbortSignal.timeout(timeoutMs)), kept);
          writeNames(folder, repo, tool, Object.keys(kept));
        };
        await undo(verdict === "restore" ? current : {});
        // The tool may be disconnected while its old sign-in is put back.
        if (verdict === "restore" && options.connected?.() !== true) await undo({});
      }
    }
  }, { staleMs: 30_000, waitMs: timeoutMs });
}

export function clearToolSecrets(repo: string, tool: string, state?: string): void {
  const folder = secretFolder(state);
  withToolLock(folder, repo, tool, () => {
    const backend = secretBackend();
    if (backend !== null) removeValue(backend, secretItem(folder, repo, tool));
    for (const file of [toolFile(folder, repo, tool, ".json"), legacyFile(folder, repo, tool)]) if (file !== null && existsSync(file)) destroyOwnFile(file);
    rmSync(toolFile(folder, repo, tool, ".names.json"), { force: true });
  });
}

/**
 * One renewal of a sign-in at a time, across Toolroll's processes (a lock in its folder) and within one: a service
 * that rotates its refresh token on every use would otherwise see the same one twice, and whichever answer was saved
 * last would be the newest only by luck.
 */
export function renewingSignIn<T>(repo: string, tool: string, state: string | undefined, work: (turn: RenewalTurn) => Promise<T>, options: { waitMs?: number } = {}): Promise<T> {
  const folder = secretFolder(state);
  const waitMs = options.waitMs ?? RUN_SIGN_IN_WAIT_MS, deadlineMs = Math.ceil(waitMs * 1.5);
  let wanted = true;
  const turn = oneAtATime(`${folder.root}\0${repo}\0${tool}`, () => {
    // A caller that stopped waiting gives its place up: nothing is renewed for a run that already started without it.
    if (!wanted) return Promise.reject(new RenewalLate(`${tool}'s sign-in renewal was no longer wanted`));
    // Each turn ends by its deadline, answered or not, so one renewal that never settles (a service, the keychain)
    // cannot hold every later build and the worker's own pass behind it. Past the deadline the lock is released, so
    // the abandoned work may save nothing (`held`) and a token it still gets is revoked (`wanted`).
    return withSecretLockAsync(folder, `${repoHash(repo)}.${toolName(tool)}.renew`, () => new Promise<T>((resolve, reject) => {
      // The caller may have stopped waiting while another process held the lock: the turn ends without renewing.
      if (!wanted) { reject(new RenewalLate(`${tool}'s sign-in renewal was no longer wanted`)); return; }
      const late = new AbortController();
      const timer = setTimeout(() => { late.abort(); reject(new RenewalLate(`${tool}'s sign-in renewal didn't finish within ${Math.round(deadlineMs / 1000)} s`)); }, deadlineMs);
      work({ signal: late.signal, held: () => !late.signal.aborted, wanted: () => wanted && !late.signal.aborted }).then(resolve, reject).finally(() => clearTimeout(timer));
    }), { waitMs: deadlineMs });
  });
  return withinDeadline(turn, waitMs, `${tool}'s sign-in`).catch((error: unknown) => { wanted = false; throw error; });
}

/** One turn at renewing: aborted at its deadline; `held` while the lock is still this turn's, `wanted` while its caller still waits. */
export type RenewalTurn = { signal: AbortSignal; held: () => boolean; wanted: () => boolean };
/** The longest a run waits for one tool's sign-in before it starts without that tool; a turn's deadline is 1.5 times it. */
export const RUN_SIGN_IN_WAIT_MS = 20_000;

/** Required secrets with no value yet: the tool is left out of builds until they are set. */
export function missingSecrets(spec: ToolSpec, values: Record<string, string>): string[] {
  return spec.secrets.filter(one => !one.optional && (values[one.name] ?? "") === "").map(one => one.name);
}

// ---- found on this computer ------------------------------------------------------

/** A server already configured on this computer, ready to add to a project (values moved, never shown). */
export type FoundTool = { spec: ToolSpec; source: string; values: Record<string, string> };

const envName = (raw: string): string => raw.toUpperCase().replace(/[^A-Z0-9_]/g, "_").replace(/^[^A-Z]+/, "") || "SECRET";

function fromClaudeEntry(name: string, raw: unknown, source: string): FoundTool | null {
  if (raw === null || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const type = typeof entry["type"] === "string" ? entry["type"] : typeof entry["command"] === "string" ? "stdio" : typeof entry["url"] === "string" ? "http" : "";
  const values: Record<string, string> = {};
  const secrets: ToolSecret[] = [];
  const keep = (secret: string, value: unknown) => {
    if (typeof value !== "string" || !SECRET_NAME.test(secret) || RESERVED_ENV.has(secret)) return false;
    values[secret] = value;
    if (!secrets.some(one => one.name === secret)) secrets.push({ name: secret, optional: false });
    return true;
  };
  try {
    if (type === "stdio") {
      for (const [key, value] of Object.entries((entry["env"] ?? {}) as Record<string, unknown>)) keep(key, value);
      const spec = validateToolSpec({ name: name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, LIMITS.name), transport: "stdio", command: entry["command"], args: entry["args"] ?? [], secrets });
      return { spec, source, values };
    }
    if (type === "http") {
      let bearer: string | null = null;
      const headerSecrets: Record<string, string> = {};
      for (const [header, value] of Object.entries((entry["headers"] ?? {}) as Record<string, unknown>)) {
        if (typeof value !== "string") continue;
        const bearerValue = header.toLowerCase() === "authorization" ? /^Bearer\s+(.+)$/i.exec(value)?.[1] : undefined;
        const secret = envName(`${name}_${bearerValue !== undefined ? "token" : header}`);
        if (bearerValue !== undefined) { if (keep(secret, bearerValue)) bearer = secret; }
        else if (keep(secret, value)) headerSecrets[header] = secret;
      }
      const spec = validateToolSpec({ name: name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, LIMITS.name), transport: "http", url: entry["url"], secrets, bearer, headerSecrets });
      return { spec, source, values };
    }
  } catch {
    return null;
  }
  return null;
}

function fromCodexEntry(raw: unknown, environment: NodeJS.ProcessEnv): FoundTool | null {
  if (raw === null || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const name = typeof entry["name"] === "string" ? entry["name"] : "";
  const transport = (entry["transport"] ?? {}) as Record<string, unknown>;
  const values: Record<string, string> = {};
  const secrets: ToolSecret[] = [];
  const keep = (secret: string, value: unknown) => {
    if (typeof value !== "string" || value === "" || !SECRET_NAME.test(secret) || RESERVED_ENV.has(secret)) return false;
    values[secret] = value;
    if (!secrets.some(one => one.name === secret)) secrets.push({ name: secret, optional: false });
    return true;
  };
  try {
    if (transport["type"] === "stdio") {
      for (const [key, value] of Object.entries((transport["env"] ?? {}) as Record<string, unknown>)) keep(key, value);
      for (const key of Array.isArray(transport["env_vars"]) ? transport["env_vars"] : []) if (typeof key === "string") keep(key, environment[key]);
      let command = typeof transport["command"] === "string" ? transport["command"] : "";
      const cwd = typeof transport["cwd"] === "string" ? transport["cwd"] : null;
      if (!isAbsolute(command) && command.includes("/") && cwd !== null && isAbsolute(cwd)) command = join(cwd, command);
      const spec = validateToolSpec({ name: name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, LIMITS.name), transport: "stdio", command, args: transport["args"] ?? [], secrets });
      return { spec, source: "Codex on this computer", values };
    }
    if (transport["type"] === "streamable_http") {
      let bearer: string | null = null;
      const headerSecrets: Record<string, string> = {};
      const bearerName = typeof transport["bearer_token_env_var"] === "string" ? transport["bearer_token_env_var"] : null;
      if (bearerName !== null && keep(bearerName, environment[bearerName])) bearer = bearerName;
      for (const [header, env] of Object.entries((transport["env_http_headers"] ?? {}) as Record<string, unknown>)) if (typeof env === "string" && keep(env, environment[env])) headerSecrets[header] = env;
      for (const [header, value] of Object.entries((transport["http_headers"] ?? {}) as Record<string, unknown>)) {
        const secret = envName(`${name}_${header}`);
        if (keep(secret, value)) headerSecrets[header] = secret;
      }
      const spec = validateToolSpec({ name: name.toLowerCase().replace(/[^a-z0-9_-]/g, "-").slice(0, LIMITS.name), transport: "http", url: transport["url"], secrets, bearer, headerSecrets });
      return { spec, source: "Codex on this computer", values };
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * The MCP servers this computer already configures for a project: the
 * repository's `.mcp.json`, Claude's global and per-project servers, and
 * Codex's (from `codex mcp list --json`, passed in). The first of each
 * name wins; unusable entries are left out.
 */
export function discoverTools(repo: string, codexServers: unknown[] | null, home: string = homedir(), environment: NodeJS.ProcessEnv = process.env,
  projectConfig?: Record<string, unknown> | null): FoundTool[] {
  const found: FoundTool[] = [];
  const add = (one: FoundTool | null) => { if (one !== null && !found.some(other => other.spec.name === one.spec.name)) found.push(one); };
  const readJson = (file: string): Record<string, unknown> | null => {
    try { const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown; return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : null; } catch { return null; }
  };
  // The project's own file as given (the console reads it off its thread: folder-look.ts), else as last read there
  // (savedProjectMcp), else read here (the CLI and the worker).
  const project = projectConfig !== undefined ? projectConfig : savedProjectMcp.has(repo) ? savedProjectMcp.get(repo) ?? null : readJson(join(repo, ".mcp.json"));
  for (const [name, raw] of Object.entries((project?.["mcpServers"] ?? {}) as Record<string, unknown>)) add(fromClaudeEntry(name, raw, "this project's .mcp.json"));
  const claude = readJson(join(home, ".claude.json"));
  const perProject = ((claude?.["projects"] ?? {}) as Record<string, Record<string, unknown>>)[repo]?.["mcpServers"] ?? {};
  for (const [name, raw] of Object.entries(perProject as Record<string, unknown>)) add(fromClaudeEntry(name, raw, "Claude for this project"));
  for (const [name, raw] of Object.entries((claude?.["mcpServers"] ?? {}) as Record<string, unknown>)) add(fromClaudeEntry(name, raw, "Claude on this computer"));
  for (const raw of codexServers ?? []) add(fromCodexEntry(raw, environment));
  return found;
}

// ---- the Test button --------------------------------------------------------------

const PROTOCOL = "2025-06-18";
const initialize = (id: number) => ({ jsonrpc: "2.0", id, method: "initialize", params: { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "toolroll", version: "1" } } });

function toolNames(result: unknown): string[] {
  const tools = (result as { tools?: unknown } | null)?.tools;
  return Array.isArray(tools) ? tools.map(one => (one as { name?: unknown }).name).filter((name): name is string => typeof name === "string").slice(0, 200) : [];
}

type McpRequest = { method: string; params: unknown; doing: string };
/** `unanswered`: the request itself went out and nothing came back, so it may have been carried out all the same. */
type McpFailure = { ok: false; problem: string; unanswered?: true; refused?: true };
type McpAnswer = { ok: true; result: unknown } | McpFailure;

/** JSON-RPC's own errors for a request that never began: not a request, no such method, wrong input. */
const NEVER_BEGAN: readonly unknown[] = [-32600, -32601, -32602];
type McpError = { code?: unknown; message?: unknown };
/** A server that answered with an error. Any but those three (a time limit of its own, trouble inside), or one its web
 * server sent as its own trouble, may have come after the request was carried out. */
function troubled(error: McpError, doing: string, values: Readonly<Record<string, string>>, status = 200): McpAnswer {
  const said = safeLine(String(error.message ?? "error"), values);
  return NEVER_BEGAN.includes(error.code) && status < 500 ? { ok: false, problem: `It refused ${doing}: ${said}.` } : { ok: false, problem: `It had trouble ${doing}: ${said}.`, unanswered: true };
}

/** Whether a failed fetch certainly sent nothing: the address was no good, wasn't found, took no connection, or its
 * certificate was refused. Anything else (a timeout, a connection that ended) may have been carried out. */
export function neverReached(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; message?: unknown } } | null)?.cause;
  return cause?.message === "bad port" || (typeof cause?.code === "string"
    && /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT_TIMEOUT|ERR_INVALID_URL|ERR_SSL_WRONG_VERSION_NUMBER|CERT_.*|ERR_TLS_CERT.*|UNABLE_TO_.*|DEPTH_ZERO_.*|SELF_SIGNED_.*)$/.test(cause.code));
}

/** Start the server once, ask for its tools, and stop it: the proof a build can use it. */
export async function testTool(spec: ToolSpec, values: Record<string, string>, options: { fetcher?: typeof fetch; timeoutMs?: number; env?: NodeJS.ProcessEnv; omitEnv?: readonly string[]; server: ToolServer | Promise<ToolServer> }): Promise<{ ok: true; tools: string[]; reads: string[] } | McpFailure> {
  const answer = await exchange(spec, values, { method: "tools/list", params: {}, doing: "listing its tools" }, options);
  return answer.ok ? { ok: true, tools: toolNames(answer.result), reads: toolActions(answer.result).filter(one => one.readOnly).map(one => one.name) } : answer;
}

/**
 * Start the server once and read what each of its tools does (v94): the name,
 * its description, what input it takes, and whether it says it only reads.
 * A subagent is offered these, each under its own rule.
 */
export async function listProjectToolActions(spec: ToolSpec, values: Record<string, string>, options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; omitEnv?: readonly string[]; server: ToolServer | Promise<ToolServer> }): Promise<{ ok: true; actions: ToolActionInfo[] } | { ok: false; problem: string }> {
  const answer = await exchange(spec, values, { method: "tools/list", params: {}, doing: "listing its tools" }, options);
  return answer.ok ? { ok: true, actions: toolActions(answer.result) } : answer;
}

export function toolActions(result: unknown): ToolActionInfo[] {
  const tools = (result as { tools?: unknown } | null)?.tools;
  if (!Array.isArray(tools)) return [];
  return tools.flatMap(raw => {
    const one = raw as { name?: unknown; description?: unknown; inputSchema?: unknown; annotations?: { readOnlyHint?: unknown } };
    if (typeof one.name !== "string" || !/^[A-Za-z0-9_.-]{1,64}$/.test(one.name)) return [];
    const input = one.inputSchema !== null && typeof one.inputSchema === "object" && !Array.isArray(one.inputSchema) && JSON.stringify(one.inputSchema).length <= 8000 ? one.inputSchema as Record<string, unknown> : null;
    return [{ name: one.name, about: typeof one.description === "string" ? safeLine(one.description).slice(0, 300) : "", input, readOnly: one.annotations?.readOnlyHint === true }];
  }).slice(0, 100);
}

export type ToolCall = { ok: true; text: string; isError: boolean } | { ok: false; problem: string; unanswered?: true };

/**
 * Start the server once, call one of its tools, and stop it (v87): a flow's
 * "Use a tool" step. The answer's text parts are kept; a tool that says it
 * failed (isError) is an answer, not trouble reaching it.
 */
export async function callProjectTool(spec: ToolSpec, values: Record<string, string>, name: string, args: Record<string, unknown>, options: { timeoutMs?: number; env?: NodeJS.ProcessEnv; omitEnv?: readonly string[]; server: ToolServer | Promise<ToolServer> }): Promise<ToolCall> {
  const answer = await exchange(spec, values, { method: "tools/call", params: { name, arguments: args }, doing: `using ${name}` }, options);
  if (!answer.ok) return answer;
  const result = (answer.result ?? {}) as { content?: unknown; isError?: unknown; structuredContent?: unknown };
  const parts = Array.isArray(result.content) ? result.content : [];
  const text = parts.map(part => (part as { type?: unknown; text?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? String((part as { text: string }).text) : "").filter(Boolean).join("\n")
    || (result.structuredContent === undefined ? "" : JSON.stringify(result.structuredContent));
  return { ok: true, text, isError: result.isError === true };
}

async function exchange(spec: ToolSpec, values: Record<string, string>, request: McpRequest, options: { fetcher?: typeof fetch; timeoutMs?: number; env?: NodeJS.ProcessEnv; omitEnv?: readonly string[]; server: ToolServer | Promise<ToolServer> }): Promise<McpAnswer> {
  // The server's fence may still be on its way (toolServerFor): an answer that isn't used is never an unhandled failure.
  const served = Promise.resolve(options.server);
  served.catch(() => undefined);
  const missing = missingSecrets(spec, values);
  if (missing.length > 0) return { ok: false, problem: `Set ${missing.join(", ")} first.` };
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (spec.transport === "http") return exchangeHttp(spec, values, timeoutMs, request, options.fetcher);
  // A local server starts only in the server fence its caller made (toolServerFor), never bare.
  const server = await served;
  if ("problem" in server) return { ok: false, problem: server.problem };
  return exchangeStdio(spec, values, timeoutMs, options.env ?? process.env, options.omitEnv ?? [], request, server.fence);
}

/** The environment a direct stdio tool child spawns with: base less omit, plus the tool's own values, never carrying
 * a lead-token variable (and when fenced, no chat or vault variable unless explicitly in the tool's own values). */
export function stdioToolEnv(
  base: NodeJS.ProcessEnv,
  omit: readonly string[],
  values: Readonly<Record<string, string>>,
  fenced: boolean,
  launchEnv: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of omit) delete env[name];
  delete env["CLAUDE_CODE_OAUTH_TOKEN"];
  delete env["CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR"];
  delete env["CCR_OAUTH_TOKEN_FILE"];
  Object.assign(env, values);
  const filtered = Object.fromEntries(
    Object.entries(env).filter(([name]) => !isLeadTokenEnvName(name) && (!fenced || !isProtectedEnvName(name) || Object.hasOwn(values, name))),
  );
  return { ...launchEnv, ...filtered };
}

function exchangeStdio(spec: ToolSpec, values: Record<string, string>, timeoutMs: number, base: NodeJS.ProcessEnv, omit: readonly string[], request: McpRequest, fence: LaunchFence | null): Promise<McpAnswer> {
  return new Promise(resolve => {
    let child: ReturnType<typeof spawn>;
    try {
      const kept = omit.length === 0 ? base : Object.fromEntries(Object.entries(base).filter(([name]) => !omit.includes(name)));
      const childEnv = stdioToolEnv(base, omit, values, fence !== null, playwrightMcpEnv(spec, { ...kept, ...values }));
      const launch = confined(spec.command!, spec.args, { ...fence, temp: childEnv["TMPDIR"] });
      // A fenced server gets no chat or vault variable (protected-storage.ts) but the tool's own secrets, set by name;
      // no server ever receives a lead-token variable.
      child = spawn(launch.file, launch.args, { env: { ...(fence === null ? childEnv : personEnv(childEnv)), ...launch.env }, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    } catch (error) {
      if (error instanceof ContainmentRefusal) { resolve({ ok: false, problem: error.message }); return; }
      resolve({ ok: false, problem: `It could not start: ${error instanceof Error ? error.message : "unknown error"}.` });
      return;
    }
    let settled = false, buffer = "", stderr = "", asked = false;
    const finish = (outcome: McpAnswer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (child.pid !== undefined && process.platform !== "win32") process.kill(-child.pid, "SIGTERM"); else child.kill("SIGTERM"); } catch { /* already gone */ }
      resolve(outcome);
    };
    const lost = (problem: string) => finish({ ok: false, problem, ...(asked ? { unanswered: true as const } : {}) });
    const timer = setTimeout(() => lost(`It did not answer within ${Math.round(timeoutMs / 1000)} seconds.`), timeoutMs);
    const send = (message: unknown) => { try { child.stdin?.write(`${JSON.stringify(message)}\n`); } catch { /* the exit handler reports */ } };
    child.on("error", error => finish({ ok: false, problem: `It could not start: ${error.message}.` }));
    child.stdin?.on("error", () => { /* it stopped reading: its exit decides */ });
    // What it said last can arrive just after its exit. A process it left behind may hold the pipe open: a second is enough.
    child.on("exit", code => {
      if (settled) return;
      const said = () => safeLine(stderr, values, cut);
      const ended = () => lost(`It stopped before ${request.doing} (exit ${code ?? "signal"})${said() === "" ? "" : `: ${said()}`}.`);
      const held = setTimeout(ended, 1_000);
      child.on("close", () => { clearTimeout(held); ended(); });
    });
    const kept = 2_000 + longestOf(values);
    let cut = false;
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; cut ||= stderr.length > kept; stderr = stderr.slice(-kept); });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline = buffer.indexOf("\n"); newline >= 0; newline = buffer.indexOf("\n")) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        let message: { id?: unknown; result?: unknown; error?: McpError };
        try { message = JSON.parse(line) as typeof message; } catch { continue; }
        if (message.id === 1) {
          if (message.error !== undefined) { finish({ ok: false, problem: `It refused to start a session: ${safeLine(String(message.error.message ?? "error"), values)}.` }); return; }
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          asked = true;
          send({ jsonrpc: "2.0", id: 2, method: request.method, params: request.params });
        } else if (message.id === 2) {
          if (message.error !== undefined) finish(troubled(message.error, request.doing, values));
          else finish({ ok: true, result: message.result });
        }
      }
    });
    send(initialize(1));
  });
}

async function exchangeHttp(spec: ToolSpec, values: Record<string, string>, timeoutMs: number, request: McpRequest, fetcher = fetch): Promise<McpAnswer> {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": PROTOCOL };
  if (spec.bearer !== null && values[spec.bearer]) headers["authorization"] = `Bearer ${values[spec.bearer]}`;
  for (const [header, secret] of Object.entries(spec.headerSecrets)) if (values[secret]) headers[header] = values[secret]!;
  const signal = AbortSignal.timeout(timeoutMs);
  // Never followed: a redirect would carry the sign-in headers to wherever it points.
  const call = async (body: unknown, session: string | null): Promise<{ status: number; session: string | null; message: { result?: unknown; error?: McpError } | null }> => {
    const response = await fetcher(spec.url!, { method: "POST", redirect: "error", headers: { ...headers, ...(session === null ? {} : { "mcp-session-id": session }) }, body: JSON.stringify(body), signal });
    const text = (await response.text()).slice(0, 2_000_000);
    const json = (response.headers.get("content-type") ?? "").includes("text/event-stream")
      ? text.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()).find(line => line.startsWith("{")) ?? ""
      : text;
    let message = null;
    try { message = json === "" ? null : JSON.parse(json) as { result?: unknown; error?: McpError }; } catch { message = null; }
    return { status: response.status, session: response.headers.get("mcp-session-id") ?? session, message };
  };
  const refused = (): McpFailure => signedIn(spec) ? { ok: false, refused: true, problem: SIGN_IN_NEXT } : { ok: false, problem: KEY_REFUSED };
  let asked = false;
  try {
    const opened = await call(initialize(1), null);
    if (opened.status === 401 || opened.status === 403) return refused();
    if (opened.status >= 400 || opened.message === null) return { ok: false, problem: `It did not start a session (HTTP ${opened.status}).` };
    if (opened.message.error !== undefined) return { ok: false, problem: `It refused to start a session: ${safeLine(String(opened.message.error.message ?? "error"), values)}.` };
    await fetcher(spec.url!, { method: "POST", redirect: "error", headers: { ...headers, ...(opened.session === null ? {} : { "mcp-session-id": opened.session }) }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), signal }).then(r => r.body?.cancel()).catch(() => undefined);
    asked = true;
    const answered = await call({ jsonrpc: "2.0", id: 2, method: request.method, params: request.params }, opened.session);
    if (answered.status === 401 || answered.status === 403) return refused();
    if (answered.status >= 500 && answered.message?.error === undefined) return { ok: false, problem: `It did not answer ${request.doing} (HTTP ${answered.status}).`, unanswered: true };
    if (answered.message === null) return { ok: false, problem: `It did not answer ${request.doing} (HTTP ${answered.status}).`, ...(answered.status >= 400 && answered.status < 500 && answered.status !== 408 ? {} : { unanswered: true as const }) };
    if (answered.message.error !== undefined) return troubled(answered.message.error, request.doing, values, answered.status);
    return { ok: true, result: answered.message.result };
  } catch (error) {
    return { ok: false, problem: error instanceof Error && error.name === "TimeoutError" ? `It did not answer within ${Math.round(timeoutMs / 1000)} seconds.` : localAppOf(spec)?.offline ?? "It could not be reached.",
      ...(asked && !neverReached(error) ? { unanswered: true as const } : {}) };
  }
}

const longestOf = (values: Readonly<Record<string, string>>): number => Math.max(0, ...Object.values(values).map(one => one.length));

/** One line of a server's own words, never a secret: not one of the tool's own `values`, nor anything shaped like one.
 * Both are looked for before the line is shortened. Each value becomes one character first, so text only gets shorter:
 * where it was `cut` at its start, the length of the longest value and the word it lands in cover any half-kept secret. */
function safeLine(text: string, values: Readonly<Record<string, string>> = {}, cut = false): string {
  for (const value of Object.values(values).filter(one => one.length >= 4).sort((a, b) => b.length - a.length)) text = text.replaceAll(value, "\0");
  if (cut) text = text.slice(longestOf(values)).replace(/^\S+/, "");
  const line = text.replace(/\s+/g, " ").trim().slice(0, 2_000).replaceAll("\0", "[secret]");
  return scanForSecrets(line).length > 0 ? "(its message was withheld: it looked like a secret)" : line.slice(0, 200);
}

// ---- launch ------------------------------------------------------------------------

/** The exact servers one launch gets, and those left out with why (`repo`: the project, from the run's record). */
export type ToolLaunch = { tools: ResolvedTool[]; skipped: { name: string; reason: string }[]; repo?: string };

/** Everything a provider spawn needs to use exactly these tools, and the
 * cleanup. `privateDir` holds the run's launch files, which name the broker
 * and its token, never a tool's secret (tool-broker.ts). */
export type ToolLaunchArgs = { computerUse?: true;
  bindComputerNetwork?: (network: NetworkFence | undefined) => void; argv: string[]; env: Record<string, string>; omitEnv: string[]; cleanup: () => void; privateDir?: string; serverPids?: () => number[]; brokerPort?: number;
  /** An ACP agent's tools, named at session/new rather than on its command line (acpToolArgs). */
  acpMcpOffer?: AcpMcpOffer };

const toml = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const tomlList = (values: readonly string[]): string => `[${values.map(toml).join(",")}]`;

/** How a launch's tools are offered: research steps' servers only their read-only actions. */
export type ToolLaunchOptions = { requestBroker?: import("./tool-broker.js").RequestBroker; builtin?: BuiltinTool; broker?: BrokerOptions; enabledTools?: Readonly<Record<string, readonly string[]>> };

/** The launch's broker, holding its tools' values; the agent gets only its address and token. */
function brokerFor(launch: ToolLaunch, options: ToolLaunchOptions): Promise<ToolBroker> {
  return startToolBroker(launch.tools.map(tool => options.requestBroker && tool.spec.name === options.requestBroker.spec.name ? options.requestBroker : tool.spec.name === "computer-use" && options.builtin ? options.builtin : ({ spec: tool.spec, values: tool.values, ...(options.enabledTools?.[tool.spec.name] === undefined ? {} : { actions: options.enabledTools[tool.spec.name]! }) })), options.broker);
}

/** A private 0700 folder for one launch's files, and its cleanup with the broker's. */
function launchFolder(broker: ToolBroker | null, options: ToolLaunchOptions): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "so-tools-"));
  chmodSync(dir, 0o700);
  if (broker && options.requestBroker?.spec.name === "toolroll-crew")
    writeFileSync(join(dir, "crew.json"), JSON.stringify({ url: broker.url("toolroll-crew"), token: broker.token }), { mode: 0o600 });
  return { dir, cleanup: () => { broker?.close(); rmSync(dir, { recursive: true, force: true }); } };
}

/**
 * Claude: only these servers, in a private 0600 file removed after the run
 * (the provider adds `--strict-mcp-config`). Each is the broker's address
 * with this launch's token: Claude and its shell share one sandbox, so the
 * file holds nothing a tool signs in with.
 */
export async function claudeToolArgs(launch: ToolLaunch, options: ToolLaunchOptions = {}): Promise<ToolLaunchArgs> {
  const broker = launch.tools.length === 0 ? null : await brokerFor(launch, options);
  const servers: Record<string, unknown> = {};
  for (const tool of launch.tools) servers[tool.spec.name] = { type: "http", url: broker!.url(tool.spec.name), headers: { Authorization: `Bearer ${broker!.token}` } };
  const { dir, cleanup } = launchFolder(broker, options);
  const file = join(dir, "mcp.json");
  writeFileSync(file, JSON.stringify({ mcpServers: servers }), { mode: 0o600 });
  return {
    argv: ["--mcp-config", file],
    // A first `npx` download can take longer than the default start-up wait.
    env: launch.tools.length > 0 ? { MCP_TIMEOUT: "60000" } : {},
    omitEnv: [],
    cleanup,
    privateDir: dir,
    ...(broker === null ? {} : { serverPids: broker.pids, brokerPort: broker.port }),
  };
}

/** Where the tool launcher lives beside this module, built. */
export function toolLauncherPath(dir?: string): string {
  return launchModule("tool-launcher", dir);
}

// The guard hides the application. Only the two standalone clients go into a launch folder.
function launchModule(name: "tool-launcher" | "pi-tools-extension", dir?: string): string {
  const beside = fileURLToPath(new URL(`./${name}.js`, import.meta.url));
  if (!dir || process.platform === "win32") return beside;
  const source = existsSync(beside) ? beside : fileURLToPath(new URL(`../dist/${name}.js`, import.meta.url));
  const path = join(dir, name + ".mjs");
  writeFileSync(path, readFileSync(source), { flag: "wx", mode: 0o600 });
  return path;
}

/** The secret name a launch file gives the broker's token. */
const BROKER_TOKEN = "TOOLROLL_TOOL_TOKEN";

/**
 * Codex: each tool is named by `-c` and started through the launcher, which
 * relays it to the launch's broker. The operator's config.toml, rules, apps,
 * plugins and hooks are already off (the provider's
 * CODEX_BUILD_ISOLATION_ARGV), and nothing of config.toml is carried. Codex
 * gives its own environment to the agent's shell whatever its policy says,
 * so nothing rides it: the launch files name the broker and its token, and
 * the folder holding them is fenced from the agent.
 */
export async function codexToolArgs(launch: ToolLaunch, options: ToolLaunchOptions & { launcher?: string; node?: string } = {}): Promise<ToolLaunchArgs> {
  const argv: string[] = [];
  if (launch.tools.length === 0) return { argv, env: {}, omitEnv: [], cleanup: () => undefined };
  const broker = await brokerFor(launch, options);
  const { dir, cleanup } = launchFolder(broker, options);
  const launcher = options.launcher ?? toolLauncherPath(dir);
  const node = options.node ?? process.execPath;
  for (const tool of launch.tools) {
    const file = join(dir, `${tool.spec.name}.json`);
    const relay: ToolSpec = { ...tool.spec, transport: "http", command: null, args: [], url: broker.url(tool.spec.name), secrets: [{ name: BROKER_TOKEN, optional: false }], bearer: BROKER_TOKEN, headerSecrets: {} };
    writeFileSync(file, JSON.stringify({ spec: relay, values: { [BROKER_TOKEN]: broker.token } }), { mode: 0o600 });
    const key = `mcp_servers.${tool.spec.name}`;
    argv.push(
      "-c", `${key}.command=${toml(node)}`,
      "-c", `${key}.args=${tomlList([launcher, file])}`,
      "-c", `${key}.startup_timeout_sec=60`,
      // Adding a tool to a project is the operator's yes to its calls: an unattended build has no one to ask.
      "-c", `${key}.default_tools_approval_mode="approve"`,
    );
    // A research step's server offers only its read-only actions.
    const enabled = options.enabledTools?.[tool.spec.name];
    if (enabled !== undefined) argv.push("-c", `${key}.enabled_tools=${tomlList(enabled)}`);
  }
  return { argv, env: {}, omitEnv: [], cleanup, privateDir: dir, serverPids: broker.pids, brokerPort: broker.port };
}

/** Gemini with no tools for this launch: no MCP server of anyone's starts. */
export const GEMINI_NO_TOOLS_ARGV: readonly string[] = ["--allowed-mcp-server-names", "standing-orders-none"];

// ---- a project's tools, read and resolved -------------------------------------------

type ToolRows = Pick<Store, "projectTools">;

/** The project's active tools with their parsed definitions and last test. */
export function projectToolsOf(store: ToolRows, repo: string): ProjectTool[] {
  return store.projectTools(repo).flatMap(row => {
    try {
      const spec = validateToolSpec(JSON.parse(row.specJson) as Record<string, unknown>);
      let lastTest: ToolTest | null = null;
      try { lastTest = row.lastTestJson === null ? null : JSON.parse(row.lastTestJson) as ToolTest; } catch { lastTest = null; }
      return [{ id: row.id, repo: row.repo, name: row.name, spec, digest: row.digest, source: row.source, createdAt: row.createdAt, createdBy: row.createdBy, lastTest: normalizeCheck(lastTest, spec, row.failure) }];
    } catch {
      return [];
    }
  });
}

/**
 * The exact tools one attempt launches with: the project's active tools,
 * limited to those its approval saw (a task approved before tools were
 * sealed gets today's list), each with every required secret set. What is
 * left out says why, in words the task page can show.
 */
export function toolLaunchFor(store: Pick<Store, "projectTools" | "getRun" | "refById" | "getScope" | "toolSealFor" | "orgPolicy">, runId: number, home?: string): ToolLaunch {
  const run = store.getRun(runId);
  const ref = run === null ? null : store.refById(run.taskRef);
  if (ref === null || ref.repo === null) return { tools: [], skipped: [] };
  const approved = store.getScope(ref.externalId)?.approvedDigest ?? null;
  const seal = approved === null ? null : store.toolSealFor(ref.externalId, approved);
  return projectLaunch(store, ref.repo, seal, "added or changed after this task was approved; approve it again to use it", home);
}

/** One project's tools resolved for a launch (toolLaunchFor, prepareChatTools): organisation policy, the `seal` of the
 * digests the launch may use (null: today's list), each required secret set, sign-ins as their access token alone. */
function projectLaunch(store: Pick<Store, "projectTools" | "orgPolicy">, repo: string, seal: readonly { name: string; digest: string }[] | null, unsealed: string, home?: string): ToolLaunch {
  const launch: ToolLaunch = { tools: [], skipped: [], repo };
  const claimed = new Map<string, string>();
  const policy = store.orgPolicy();
  for (const tool of projectToolsOf(store, repo)) {
    // Sprint 8: a tool the organisation policy doesn't allow is left out, and the run says why.
    const disallowed = toolRefusal(policy, tool.name);
    if (disallowed !== null) { launch.skipped.push({ name: tool.name, reason: disallowed }); continue; }
    if (seal !== null && !seal.some(one => one.name === tool.name && one.digest === tool.digest)) {
      launch.skipped.push({ name: tool.name, reason: unsealed });
      continue;
    }
    // A tool that declares no secret never reads the store: a store that isn't ready (a process that didn't start
    // Toolroll's folder) or a keychain that refuses can't take a keyless tool out of the run.
    const values = tool.spec.secrets.length === 0 ? {} : readToolSecrets(repo, tool.name, home);
    const missing = missingSecrets(tool.spec, values);
    if (missing.length > 0) { launch.skipped.push({ name: tool.name, reason: `needs ${missing.join(", ")} set on the Tools page` }); continue; }
    // A tool connected by signing in launches with its access token alone: its refresh token, client and the rest
    // stay in the store, and a run that renews gets an access token of its own (prepareRunTools).
    const kept = signedIn(tool.spec) ? { [ACCESS]: values[ACCESS]! }
      : Object.fromEntries(tool.spec.secrets.filter(one => (values[one.name] ?? "") !== "").map(one => [one.name, values[one.name]!]));
    const clash = Object.entries(kept).find(([name, value]) => claimed.has(name) && claimed.get(name) !== value);
    if (clash !== undefined) { launch.skipped.push({ name: tool.name, reason: `uses ${clash[0]} with a different value than another tool` }); continue; }
    for (const [name, value] of Object.entries(kept)) claimed.set(name, value);
    launch.tools.push({ spec: tool.spec, digest: tool.digest, values: kept });
  }
  return launch;
}

/** What stops a build reading a local tool server's environment: this computer's platform and the OS fence its run
 * gets, both fixed by the gateway before any tool is prepared (never from a launch's own files or the checkout). */
export type ToolContainment = { platform: NodeJS.Platform; fence: FenceMethod };

/**
 * Why a local tool that carries secrets can't start for this launch, or null when it can. Its server's environment
 * holds the values, and a process of the same user can read another's (KERN_PROCARGS2, /proc/<pid>/environ) unless
 * an OS fence stops it: only the macOS sandbox around a build does (Claude, and Codex/OpenRouter on a Mac). Codex's own
 * profile, where no OS fence works, can't deny that read; Claude's own file rules and Linux's bubblewrap don't stop it, and on Linux
 * hidepid hides nothing from the same user, so Linux never starts one.
 */
export function secretToolRefusal(provider: ProviderId, containment: ToolContainment): string | null {
  // Codex in its own profile can't deny that read (its harness runs outside its command sandbox); on a Mac it runs inside
  // the OS fence, as Claude does, and takes Claude's rule below.
  if ((provider === "codex" || provider === "openrouter") && containment.fence !== "macos-sandbox") return "This tool needs a Claude build to protect its sign-in details.";
  if (containment.platform === "linux") return "Toolroll doesn't start tools with sign-in details on Linux: a build there could read them from the running tool.";
  if (containment.platform !== "darwin" || containment.fence !== "macos-sandbox") return "This agent runs without the macOS sandbox here, so it could read this tool's sign-in details. Toolroll didn't start it.";
  return null;
}

/**
 * One attempt's tools, ready for its provider, and recorded on the run:
 * what it launched with and what was left out and why. The caller spawns
 * with `argv`/`env` and calls `cleanup` when the process is done.
 */
export async function prepareRunTools(
  store: Pick<Store, "projectTools" | "getRun" | "refById" | "getScope" | "toolSealFor" | "recordRunTools" | "orgPolicy">,
  runId: number,
  provider: ProviderId,
  options: { clock?: () => Date; phase?: string; home?: string; now: Date; containment: ToolContainment; readOnly?: Readonly<Record<string, readonly string[]>>; withheld?: Readonly<Record<string, string>>; broker?: BrokerOptions; fetcher?: typeof fetch; signInWaitMs?: number },
): Promise<ToolLaunchArgs> {
  const launch = limitedTo(toolLaunchFor(store, runId, options.home), options.readOnly, options.withheld);
  const run = options.phase === "build" && !options.readOnly ? store.getRun(runId) : null;
  const task = run?.scopeDigest && store.refById(run.taskRef)?.externalId;
  const key = task && store.getScope(task)?.computerUse
    ? { kind: "build" as const, runId } : null;
  return prepareLaunch(store, launch, provider, options, json => store.recordRunTools(runId, json, options.now),
    key && store instanceof Store ? await computerTool(store, key, provider, options) : null,
    task && !key && options.clock && store instanceof Store ? (await import("./crew/tools.js")).crewTools(store, runId, task, options.clock) : undefined);
}

/**
 * One launch's tools made ready and recorded, the same for a build (prepareRunTools) and a Direct Chat turn
 * (prepareChatTools): local servers with secrets only where the agent can't read their environment, the launch's own
 * sign-ins, the provider's delivery, and the record of what it got and what was left out and why.
 */
async function computerTool(store: Store, key: { kind: "build"; runId: number } | { kind: "chat"; turnId: string },
  provider: ProviderId, options: { containment: ToolContainment; now: Date }) {
  const launch = { ...key, phase: key.kind, provider, ...options.containment };
  const send = (secret: string, op?: Parameters<typeof callConsole>[2]) => callConsole(store, secret, op);
  const initial = mintLaunch(store, launch, send, options.now);
  if (initial.allow || initial.reason !== "not_connected" || connectedPeer(store)) return initial;
  const verified = await consolePeer(store);
  return verified ? mintLaunch(store, launch, send, new Date(), verified) : initial;
}

async function prepareLaunch(store: ToolRows, launch: ToolLaunch, provider: ProviderId, options: { home?: string; now: Date; containment: ToolContainment; readOnly?: Readonly<Record<string, readonly string[]>>; broker?: BrokerOptions; fetcher?: typeof fetch; signInWaitMs?: number }, record: (json: string) => void, computer: Awaited<ReturnType<typeof computerTool>> | null, requestBroker?: ToolLaunchOptions["requestBroker"]): Promise<ToolLaunchArgs> {
  if (computer?.allow) {
    // mcp-connect also uses this module to renew sign-ins.
    const { grantOf, ONE_CLICK, readOnlyGrant, researchToolsOf } = await import("./mcp-connect.js");
    const repo = launch.repo!;
    const tools = projectToolsOf(store, repo).filter(tool =>
      launch.tools.some(t => t.spec.name === tool.name && t.digest === tool.digest && toolDigest(t.spec) === tool.digest) &&
      (localAppOf(tool.spec) || (ONE_CLICK.some(s => s.id === tool.name && s.url === tool.spec.url) &&
        readOnlyGrant(grantOf(repo, tool.name, options.home)))));
    const { reads } = researchToolsOf(tools, null, name => grantOf(repo, name, options.home));
    const reason = "withheld while computer use is on; approve a separate task for writes";
    launch = limitedTo(launch, reads, Object.fromEntries(launch.tools.map(t => [t.spec.name, reason])));
    options = { ...options, readOnly: reads };
  } else if (computer && computer.reason !== "chat_disabled" && computer.reason !== "unfenced") {
    launch.skipped.push({ name: "computer-use", reason: computer.reason === "network_open" ? "Computer use is unavailable because Toolroll can’t restrict network access." : "Computer use is not connected." });
  }
  // A local server with secrets starts only where the build can't read its environment; the rest are left out,
  // saying why, before the broker exists. Every harness gets the same tools, each in its own way (deliverTools); one
  // that can't take them now starts none, saying why.
  const unreachable = toolsUnreachable(provider);
  const toolless = unreachable !== null;
  const refusal = toolless ? null : secretToolRefusal(provider, options.containment);
  if (refusal !== null) {
    launch.tools = launch.tools.filter(one => {
      if (one.spec.transport === "http" || Object.keys(one.values).length === 0) return true;
      launch.skipped.push({ name: one.spec.name, reason: refusal });
      return false;
    });
  }
  const revokes = toolless ? [] : await signInRun(store, launch, { computer: !!computer?.allow, readOnly: options.readOnly !== undefined, now: options.now, ...(options.home === undefined ? {} : { home: options.home }), ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }), ...(options.signInWaitMs === undefined ? {} : { waitMs: options.signInWaitMs }) });
  const revoke = () => Promise.all(revokes.splice(0).map(one => one())).then(() => undefined);
  let networkBound = false;
  const offered: ToolLaunchOptions = { ...(options.readOnly === undefined ? {} : { enabledTools: options.readOnly }), ...(options.broker === undefined ? {} : { broker: options.broker }) };
  if (computer?.allow) {
    // Only public discovery metadata goes to the provider delivery adapters.
    offered.builtin = { kind: "builtin", spec: { name: "computer-use" }, call: async op => {
      if (op && !networkBound) return "not connected";
      return computer.call(op);
    } };
    launch.tools.push({ digest: computer.digest, values: {}, spec: { name: "computer-use", transport: "http", url: null, command: null, args: [], secrets: [], bearer: null, headerSecrets: {}, about: "Computer use" } });
  }
  if (requestBroker && !computer?.allow && !toolless && !launch.tools.some(t => t.spec.name === requestBroker.spec.name)) {
    offered.requestBroker = requestBroker;
    const spec: ToolSpec = { name: requestBroker.spec.name, transport: "http", url: null, command: null, args: [], secrets: [], bearer: null, headerSecrets: {}, about: requestBroker.spec.name === "toolroll-crew" ? "Crew chat" : "Request a secret" };
    launch.tools.push({ digest: toolDigest(spec), values: {}, spec });
  }
  let launched: ToolLaunchArgs;
  try {
    launched = toolless ? noToolsArgs(provider) : await deliverTools(provider, launch, offered);
  } catch (error) {
    if (computer?.allow) computer.close();
    // Tokens were made for a run that won't start: each is revoked, and the run with them.
    if (revokes.length === 0) throw error;
    await revoke();
    throw new RunSignInError("This run's tools couldn't be prepared, so it didn't start; the sign-ins made for it were revoked.");
  }
  // The run's own sign-ins end with it: the broker closes first, so nothing uses a token as it is revoked.
  const prepared: ToolLaunchArgs = revokes.length === 0 ? launched : { ...launched, cleanup: () => { launched.cleanup(); void revoke(); } };
  if (offered.requestBroker?.spec.name === "toolroll-crew" && prepared.privateDir)
    prepared.env["TOOLROLL_CREW_CONFIG"] = join(prepared.privateDir, "crew.json");
  const skipped = toolless
    ? [...launch.skipped, ...launch.tools.map(one => ({ name: one.spec.name, reason: unreachable }))]
    : launch.skipped;
  try {
    record(JSON.stringify({
      provider,
      tools: toolless ? [] : launch.tools.map(one => ({ name: one.spec.name, digest: one.digest })),
      skipped,
    }));
  } catch (error) {
    launched.cleanup();
    if (computer?.allow) computer.close();
    await revoke();
    throw revokes.length === 0 ? error : new RunSignInError("This run's tools couldn't be recorded, so it didn't start; the sign-ins made for it were revoked.");
  }
  if (!computer?.allow) return prepared;
  const argv = provider === "claude" ? ["--no-session-persistence", ...prepared.argv] : prepared.argv;
  return {
    ...prepared, argv, computerUse: true,
    bindComputerNetwork(network) {
      networkBound = network?.mode === "allowlist" && network.loopback === "proxy-only" &&
        !!network.token && network.proxyPort > 0 && network.proxyPort !== prepared.brokerPort &&
        network.listenPort === undefined && network.brokerPorts.length === 1 && network.brokerPorts[0] === prepared.brokerPort;
      if (!networkBound) throw Error("Computer use requires a private network proxy.");
    },
    cleanup: () => { networkBound = false; try { prepared.cleanup(); } finally { computer.close(); } },
  };
}

/** A run whose sign-ins couldn't all be made and kept: it doesn't start, and every token made for it is revoked. */
export class RunSignInError extends Error {}

/** What a Direct Chat turn's tools are prepared from: the chat's own records (its thread's project and person), never
 * anything its clone says. `agent` is the chat's agent, as recorded; `provider` is how its tools are delivered. */
export type ChatToolTurn = { requestedName?: string; onSecretRequest?: () => void; turnId: string; threadId: string; person: string; repo: string; agent: string };
export type ChatToolStore = Pick<Store, "projectTools" | "orgPolicy" | "accountOf" | "accountCanAccess" | "handle">;

/** Why `person` can't hand this chat's agent the project's tools now (re-read at the moment of use), or null when they can:
 * a signed-in approver, not revoked, with access to the project. */
export function chatToolAuthority(store: Pick<Store, "accountOf" | "accountCanAccess">, person: string, repo: string): string | null {
  const account = store.accountOf(person);
  if (account === null || account.revokedAt !== null || account.role !== "approver") return "this chat's person can't use this project's tools any more";
  return store.accountCanAccess(person, repo) ? null : "this chat's person has no access to this project any more";
}

/**
 * The project's tools for one Direct Chat turn, through the builders' own path (docs/every-agent-plan.md step 4): the
 * same organisation policy, secret containment, sign-ins, delivery and recording as a build (prepareLaunch). What a build
 * holds to its task's approval, a chat holds to the project's own list, each tool's definition still the one its digest
 * names; and it is re-read for every turn, so a tool removed or disallowed mid-chat isn't handed to the next one. The
 * chat's person must still be an approver with access to the project. The caller spawns with what comes back and calls
 * `cleanup` when the turn is done.
 */
export async function prepareChatTools(store: ChatToolStore, turn: ChatToolTurn, provider: ProviderId,
  options: { home?: string; now: Date; containment: ToolContainment; broker?: BrokerOptions; fetcher?: typeof fetch }): Promise<ToolLaunchArgs> {
  const record = (json: string) => recordDirectChatTools(store, turn, json, options.now);
  const refused = chatToolAuthority(store, turn.person, turn.repo);
  if (refused !== null) {
    record(JSON.stringify({ provider, tools: [], skipped: projectToolsOf(store, turn.repo).map(one => ({ name: one.name, reason: refused })) }));
    return noToolsArgs(provider);
  }
  const intact = projectToolsOf(store, turn.repo).map(one => ({ name: one.name, digest: toolDigest(one.spec) }));
  const launch = projectLaunch(store, turn.repo, intact, "its saved definition doesn't match what was added; add it again on the Tools page", options.home);
  const builtin = store instanceof Store && turn.agent === provider && store.handle.prepare(
    "SELECT 1 FROM direct_chat_turn t JOIN direct_chat_thread h ON h.id=t.thread_id WHERE t.id=? AND h.id=? AND h.owner=? AND h.repo=?"
  ).get(turn.turnId,turn.threadId,turn.person,turn.repo)
    ? await computerTool(store, { kind: "chat", turnId: turn.turnId }, provider, options) : null;
  const canAsk = turn.onSecretRequest && store instanceof Store && options.containment.fence !== "none" && (provider === "claude" || provider === "codex")
    && store.serviceCursor("turbo-turn:" + turn.turnId) === 0 && store.handle.prepare(
      "SELECT 1 FROM direct_chat_custody WHERE turn_id=? AND settled_at IS NULL").get(turn.turnId);
  if (!canAsk || !(store instanceof Store)) return prepareLaunch(store, launch, provider, options, record, builtin);
  const { parkSecret, readSecretRequest, requestTool } = await import("./agent-thread/secret-request.js");
  return prepareLaunch(store, launch, provider, options, record, builtin, {
    kind: "request", spec: { name: "toolroll-secrets" }, definition: requestTool,
    request: async (raw, active) => {
      if (!readSecretRequest(raw)) return "Use a non-reserved environment name and short plain text without links.";
      const { runHardenedMainGitAsync } = await import("./agent-thread/git-workspace.js");
      const ignored = await runHardenedMainGitAsync(["check-ignore", "-q", "--", ".env"], turn.repo).then(() => true, () => false);
      if (!active() || chatToolAuthority(store, turn.person, turn.repo)) return "This turn can no longer ask.";
      return parkSecret(store, turn, raw, new Date(), turn.onSecretRequest, ignored);
    },
  });
}

/** A Direct Chat turn whose agent can't be handed the project's tools yet: none, and the record says why for each. */
export function recordChatToolsWithheld(store: ChatToolStore, turn: ChatToolTurn, reason: string, now: Date): void {
  recordDirectChatTools(store, turn, JSON.stringify({ provider: null, tools: [], skipped: projectToolsOf(store, turn.repo).map(one => ({ name: one.name, reason })) }), now);
}

/**
 * Each signed-in tool's own access token for this run (oauth-run-token.ts), read and renewed here, outside the fence,
 * one renewal at a time across Toolroll's processes. A rotated refresh token is saved before the run is let in, without
 * holding the event loop; when it can't be (a locked keychain, one that doesn't answer in time), that tool's token is
 * revoked and the run starts without it, with a note to connect it again: the service has likely retired the saved
 * refresh token already, and a sign-in problem never costs a run its agent. When anything else fails once a token is
 * made, every token made for this run is revoked, the saved sign-in is left as it was, and the run doesn't start
 * (RunSignInError). Only the new access token joins the launch. A tool that can't be signed in is left out, saying
 * why. Returns how to revoke the run's tokens.
 */
async function signInRun(store: ToolRows, launch: ToolLaunch, options: { computer: boolean; readOnly: boolean; now: Date; home?: string; fetcher?: typeof fetch; waitMs?: number }): Promise<(() => Promise<void>)[]> {
  const waitMs = options.waitMs ?? RUN_SIGN_IN_WAIT_MS;
  // A save gets at most half the run's wait, so a keychain that doesn't answer is said as such, inside the wait.
  const saveMs = Math.min(SECRET_SAVE_MS, Math.ceil(waitMs / 2));
  const repo = launch.repo;
  const revokes: (() => Promise<void>)[] = [];
  if (repo === undefined) return revokes;
  const kept: ResolvedTool[] = [];
  try {
    for (const tool of launch.tools) {
      if (!signedIn(tool.spec)) { kept.push(tool); continue; }
      let minted: Awaited<ReturnType<typeof mintRunToken>> | { ok: true; token: null };
      try {
      const activeId = () => store.projectTools(repo).find(row => row.name === tool.spec.name && row.digest === tool.digest)?.id;
      const id = activeId();
      minted = await renewingSignIn(repo, tool.spec.name, options.home, async turn => {
        if (id === undefined || activeId() !== id) return { ok: false as const, reason: "the connection changed" };
        const values = readToolSecrets(repo, tool.spec.name, options.home);
        if (options.computer && !(await import("./mcp-connect.js")).readOnlyGrant(scopeList(values[GRANTED]))) {
          return { ok: false as const, reason: "This connection no longer has read-only access." };
        }
        // No refresh token: the one access token the sign-in gave stays in the broker, like a key.
        if (!mintsRunTokens(values)) return { ok: true as const, token: null };
        const scope = runScope(scopeList(values[GRANTED]), options.readOnly);
        const answer = await mintRunToken(values, { scope, now: options.now, signal: turn.signal, ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }) });
        // A token for a run that stopped waiting is revoked now, never left to run out.
        if (answer.ok && answer.token.revoke !== null) { if (turn.wanted()) revokes.push(answer.token.revoke); else void answer.token.revoke(); }
        // Past its deadline the lock is another turn's: nothing is saved out of turn over a newer sign-in. A save that
        // outlives the deadline is still only made over the refresh token this renewal spent (a reconnection wins).
        if (answer.ok && answer.token.rotated !== null && turn.held()) {
          const saved = await setToolSecretsAsync(repo, tool.spec.name, { [REFRESH]: answer.token.rotated }, options.home, { expectRefresh: values[REFRESH]!, timeoutMs: saveMs, acceptSave: () => activeId() === id ? "save" : "remove" }).catch(() => null);
          if (saved !== "saved") {
            if (activeId() !== id) void revokeAccessToken(values, answer.token.rotated, { hint: "refresh_token", ...(options.fetcher ? { fetcher: options.fetcher } : {}) });
            // The service has most likely retired the saved refresh token already, so refusing the run would save
            // nothing: the run goes on without this tool, its token is revoked, and the person is told to connect it again.
            const revoke = answer.token.revoke;
            if (revoke !== null) { const at = revokes.indexOf(revoke); if (at >= 0) revokes.splice(at, 1); void revoke(); }
            return { ok: false as const, reason: "its renewed sign-in couldn't be saved; connect it again on the Tools page" };
          }
        }
        return answer;
      }, { waitMs });
      } catch (error) {
        // A sign-in that can't be had in time leaves this run without that tool, never without its agent.
        if (!(error instanceof RenewalLate) && !(error instanceof SecretLockBusy)) throw error;
        launch.skipped.push({ name: tool.spec.name, reason: "its sign-in didn't renew in time, so this run started without it" });
        continue;
      }
      if (!minted.ok) { launch.skipped.push({ name: tool.spec.name, reason: minted.reason }); continue; }
      if (minted.token === null) { kept.push(tool); continue; }
      kept.push({ ...tool, values: { [ACCESS]: minted.token.access } });
    }
  } catch (error) {
    await Promise.all(revokes.splice(0).map(one => one()));
    if (error instanceof RunSignInError) throw error;
    throw new RunSignInError("A tool's sign-in couldn't be made for this run, so it didn't start. Check that the keychain is unlocked, then try again.");
  }
  launch.tools = kept;
  return revokes;
}

/** A research step's launch: only the servers it may read, each limited to its read-only actions; the rest left out, saying why (`withheld`, when a service has its own reason). */
function limitedTo(launch: ToolLaunch, readOnly: Readonly<Record<string, readonly string[]>> | undefined, withheld: Readonly<Record<string, string>> = {}): ToolLaunch {
  if (readOnly === undefined) return launch;
  const readable = (name: string) => Object.hasOwn(readOnly, name) && Array.isArray(readOnly[name]) && readOnly[name]!.length > 0;
  return {
    ...launch,
    tools: launch.tools.filter(one => readable(one.spec.name)),
    skipped: [...launch.skipped, ...launch.tools.filter(one => !readable(one.spec.name)).map(one => ({ name: one.spec.name, reason: withheld[one.spec.name] ?? "research reads only connected services' read-only actions" }))],
  };
}

/** When a launch's tools cannot be prepared, it still gets none of anything else's: the same isolation with an empty list. */
export function noToolsArgs(provider: ProviderId): ToolLaunchArgs {
  if (provider === "claude") return { argv: ["--mcp-config", '{"mcpServers":{}}'], env: {}, omitEnv: [], cleanup: () => undefined };
  if (provider === "gemini") return { argv: [...GEMINI_NO_TOOLS_ARGV], env: {}, omitEnv: [], cleanup: () => undefined };
  return { argv: [], env: {}, omitEnv: [], cleanup: () => undefined };
}

// ---- changing a project's tools (console and the lead share these) ------------------------

type ToolWrites = Pick<Store, "projectTools" | "addProjectTool" | "removeProjectTool" | "recordProjectToolTest">;

/** Add one tool (and, for an import, the values it brings) to a project's builds. */
export function addToolTo(store: ToolWrites, repo: string, input: ToolSpec, source: string, by: string, now: Date, options: { values?: Record<string, string>; home?: string | undefined } = {}): { ok: true; spec: ToolSpec } | { ok: false; message: string } {
  let spec: ToolSpec;
  try { spec = validateToolSpec(input as unknown as Record<string, unknown>); } catch (error) { return { ok: false, message: error instanceof Error ? error.message : "That tool is not valid." }; }
  if (!store.addProjectTool({ repo, name: spec.name, specJson: JSON.stringify(spec), digest: toolDigest(spec), source: source.slice(0, 120), by }, now)) {
    return { ok: false, message: `This project already has a tool called ${spec.name}. Remove it first to replace it.` };
  }
  const values = Object.fromEntries(Object.entries(options.values ?? {}).filter(([name, value]) => spec.secrets.some(one => one.name === name) && value !== ""));
  try {
    clearToolSecrets(repo, spec.name, options.home);
    if (Object.keys(values).length > 0) setToolSecrets(repo, spec.name, values, options.home);
  } catch {
    return { ok: true, spec };
  }
  return { ok: true, spec };
}

// Each affected project points to the same notice until the last one recovers.
export function signInNotice(store: Store, tool: ProjectTool, needed: boolean, now: Date): void {
  const prefix = "tool-sign-in:" + createHash("sha256").update(JSON.stringify([tool.createdBy, tool.name])).digest("hex") + ":";
  const key = prefix + tool.id;
  const previous = store.serviceCursor(key);
  if (needed === (previous !== 0)) return;
  if (!needed) store.handle.prepare("DELETE FROM service_cursor WHERE key = ?").run(key);
  const other = store.handle.prepare("SELECT value FROM service_cursor WHERE key >= ? AND key < ? LIMIT 1").get(prefix, prefix + ";");
  if (!needed) {
    if (!other) store.handle.prepare("UPDATE notification SET resolved_at = ? WHERE id = ? AND kind = 'tool-sign-in' AND resolved_at IS NULL").run(now.toISOString(), previous);
    return;
  }
  let notice = Number(other?.["value"]);
  if (!other) {
    const dedupeKey = prefix + randomUUID();
    store.enqueueNotification({ dedupeKey, kind: "tool-sign-in", pushClass: "attention", source: { project: tool.repo },
      recipient: tool.createdBy, subject: `Sign in again to ${tool.name}`, body: SIGN_IN_NEXT, link: "/settings/integrations" }, now);
    notice = Number(store.handle.prepare("SELECT id FROM notification WHERE dedupe_key = ?").get(dedupeKey)?.["id"]);
  }
  store.setServiceCursor(key, notice, now);
}

/** Take one tool away from every build now, with its stored secrets. */
export function removeToolFrom(store: Store, repo: string, name: string, by: string, now: Date, home?: string): boolean {
  const removed = store.transact(() => {
    const tool = projectToolsOf(store, repo).find(one => one.name === name);
    if (!store.removeProjectTool(repo, name, by, now)) return false;
    if (tool && signedIn(tool.spec)) signInNotice(store, tool, false, now);
    return true;
  });
  if (!removed) return false;
  try { clearToolSecrets(repo, name, home); } catch { /* the row is gone; an orphan file is never read */ }
  return true;
}

/** Test one tool of a project and keep the answer on it. */
export async function testToolOf(store: Store, repo: string, name: string, now: Date, options: { fetcher?: typeof fetch; home?: string | undefined; timeoutMs?: number; monotonic?: () => number; omitEnv?: readonly string[]; available?: () => boolean;
  /** Looked at in passing: a failure is not kept, so the tool stands as it stood. */
  inPassing?: true } = {}): Promise<ToolTest | null> {
  const tool = projectToolsOf(store, repo).find(one => one.name === name);
  if (tool === undefined) return null;
  if (signedIn(tool.spec)) {
    const monotonic = options.monotonic ?? (() => performance.now());
    const deadline = monotonic() + (options.timeoutMs ?? 60_000);
    return (await import("./mcp-connect.js")).checkSignIn(store, tool, now, { ...options, remaining: () => deadline - monotonic() });
  }
  const server = toolServerFor(store, repo, { ...(options.home === undefined ? {} : { home: options.home }), ...(options.available === undefined ? {} : { available: options.available }) });
  const outcome = await testTool(tool.spec, readToolSecrets(repo, name, options.home), { server, ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }), ...(options.omitEnv === undefined ? {} : { omitEnv: options.omitEnv }) });
  const test: ToolTest = outcome.ok ? { at: now.toISOString(), ok: true, tools: outcome.tools, reads: outcome.reads, problem: null }
    : { at: now.toISOString(), ok: false, tools: [], ...(tool.lastTest?.reads === undefined ? {} : { reads: tool.lastTest.reads }), problem: outcome.problem };
  if (test.ok || options.inPassing !== true) store.recordProjectToolTest(repo, name, JSON.stringify(test));
  return test;
}

/** How a tool's runs get its credentials, in the words Settings and `toolroll integrations` share. */
export type CredentialMode = { mode: "run-token" | "held-key" | "no-key"; words: string; detail: string | null };
export const CREDENTIAL_MODES: Readonly<Record<CredentialMode["mode"], Omit<CredentialMode, "mode">>> = {
  "run-token": { words: "Short-lived token per run", detail: "Each run gets its own access token when it starts, revoked or left to expire when it ends. The refresh token stays with Toolroll." },
  "held-key": { words: "Key held by Toolroll", detail: "Runs reach this tool through Toolroll, which adds the key. The key never enters a build." },
  "no-key": { words: "No key needed", detail: null },
};
/** A tool's credential mode from the names of its secrets that are set (never their values); null while a key it needs is missing. */
export function credentialModeOf(spec: ToolSpec, secretsSet: readonly string[]): CredentialMode | null {
  const mode = spec.secrets.every(one => one.optional && !secretsSet.includes(one.name)) ? "no-key" as const
    : signedIn(spec) && mintsRunTokens(secretsSet) ? "run-token" as const
      : spec.secrets.some(one => !one.optional && !secretsSet.includes(one.name)) ? null
        : "held-key" as const;
  return mode === null ? null : { mode, ...CREDENTIAL_MODES[mode] };
}

/** Names of a tool's secrets that have a value, never the values: in the keychain, from the names kept beside them. */
export function secretsSetFor(repo: string, tool: ToolSpec, state?: string): string[] {
  const folder = secretFolder(state);
  let names: string[] | null = null;
  const backend = secretBackend();
  if (backend !== null && !existsSync(toolFile(folder, repo, tool.name, ".json")) && (folder.legacy === null || !existsSync(legacyFile(folder, repo, tool.name)!))) {
    try { const listed = JSON.parse(readOwnFile(toolFile(folder, repo, tool.name, ".names.json")) ?? "null") as unknown; names = Array.isArray(listed) ? listed.filter((one): one is string => typeof one === "string") : null; } catch { names = null; }
  }
  if (names === null) {
    const values = readToolSecrets(repo, tool.name, state);
    names = Object.keys(values).filter(name => values[name] !== "");
    if (backend !== null && !inReadOnlyRequest()) writeNames(folder, repo, tool.name, names);
  }
  return tool.secrets.filter(one => names!.includes(one.name)).map(one => one.name);
}

/** Where this computer keeps tool secrets, in the words Settings and `toolroll integrations` share; `problem` when they can't be used. */
export function toolSecretStorage(): { kind: SecretStoreKind; words: string; filesOnly: boolean; problem?: string } {
  return secretStorage();
}

/** A command line split into program and arguments, honouring "double" and 'single' quotes. */
export function splitCommandLine(line: string): string[] {
  const parts: string[] = [];
  let current = "", quote: '"' | "'" | null = null, started = false;
  for (const char of line.trim()) {
    if (quote !== null) { if (char === quote) quote = null; else current += char; continue; }
    if (char === '"' || char === "'") { quote = char; started = true; continue; }
    if (/\s/.test(char)) { if (started) { parts.push(current); current = ""; started = false; } continue; }
    current += char; started = true;
  }
  if (quote !== null) throw new Error("A quote in the command is not closed.");
  if (started) parts.push(current);
  return parts;
}

/** What a tool server started outside a build needs of the store: the plane's own records of its state and pools. */
export type ToolServerStore = Pick<Store, "databaseFile" | "listWorktrees" | "unfencedAgentsAllowed" | "installationFact">;
/** toolServerFor requires a protected launch for local programs. */
export type ToolServer = { fence: LaunchFence | null } | { problem: string };

/**
 * The server fence for a project tool started outside a build (docs/plans/sandbox-parity.md C2): discovery, its Test
 * button, a flow's "Use a tool" step, a subagent's call. As the broker's servers are fenced: Toolroll's state, every
 * other launch's folder and the checkout pools denied, and nothing a build writes (its project's caches) read, so no
 * byte a build wrote can load into a process that holds the tool's secrets. Required: where this machine can't confine
 * it, it does not start.
 */
export async function toolServerFor(store: ToolServerStore, repo: string, options: { home?: string; available?: () => boolean; untrusted?: readonly string[] } = {}): Promise<ToolServer> {
  const databaseFile = store.databaseFile();
  if (!databaseFile || databaseFile === ":memory:") return { problem: GUARD_REFUSAL };
  const available = options.available ?? (() => macosFenceAvailable() || linuxFenceAvailable());
  if (!available()) {
    if (process.platform === "win32" && store.unfencedAgentsAllowed()) return { fence: null };
    return { problem: GUARD_REFUSAL };
  }
  const home = options.home ?? homedir();
  const poolRoots = [join(dirname(databaseFile), "worktrees"), ...store.listWorktrees().map(record => poolRootOf(record.path, record.repo))];
  const cache = buildCacheFolder(repo, home);
  // And whatever else the caller's agent writes (a Direct Chat's clone): never read by a process holding the tool's secrets.
  const untrusted = [cache, ...options.untrusted ?? []].filter(path => existsSync(path)).map(path => realpathSync(path));
  // The storage check, awaited off this thread (protected-storage.ts): the console's Test button never waits on it.
  let storage: ProtectedStorage;
  try {
    storage = await launchStorage(home, process.env, process.platform, undefined, undefined, {
      sandboxEnforced: true,
      databaseFile,
      store,
    });
  } catch (error) {
    const refused = storageRefusalOf(error);
    if (refused === null) throw error;
    return { problem: refused.message };
  }
  return { fence: fenceFor("tool-server", { databaseFile, primary: repo, worktree: null, home, boundary: null, binding: null, runFolders: runFolders(null), poolRoots, storage, extra: untrusted }) };
}

/** Each project's `.mcp.json` as the console last read it off its thread (its background pass): what its pages and the
 * lead offer, so neither reads a project folder on the console's thread. */
export const savedProjectMcp = new Map<string, Record<string, unknown> | null>();

// ---- one shared tool set, every harness ------------------------------------------------------

/**
 * Builder parity: every harness a build launches is handed the same project tools — the same broker, the same
 * servers, the same read-only limits for a research step — each through its own mechanism. A provider missing here
 * fails the type check, so a new harness can't silently start with fewer tools than Claude.
 */
export const TOOL_DELIVERY: Readonly<Record<"claude" | "codex" | "openrouter" | "gemini" | "pi" | "acp", string>> = {
  claude: "--mcp-config naming each tool, with --strict-mcp-config",
  codex: "-c mcp_servers.<tool> through the tool launcher",
  openrouter: "-c mcp_servers.<tool> through the tool launcher",
  gemini: "a settings file of its own (GEMINI_CLI_SYSTEM_SETTINGS_PATH) naming each tool, and --allowed-mcp-server-names naming only them",
  pi: "Toolroll's own Pi extension, named for the launch with --extension, reading a tools file of its own (TOOLROLL_PI_TOOLS) naming each tool",
  acp: "session/new's mcpServers: http when the agent reads http, else stdio through the tool launcher",
};

/** One launch's tools for its provider: every provider from the same launch and broker. */
export function deliverTools(provider: ProviderId, launch: ToolLaunch, options: ToolLaunchOptions = {}): Promise<ToolLaunchArgs> {
  if (provider === "claude") return claudeToolArgs(launch, options);
  if (provider === "codex" || provider === "openrouter") return codexToolArgs(launch, options);
  if (provider === "gemini") return geminiToolArgs(launch, options);
  if (provider === "pi") return piToolArgs(launch, options);
  if (isAcpProvider(provider)) return acpToolArgs(launch, options);
  const unknown: never = provider;
  throw new Error(`No way to hand ${String(unknown)} its tools.`);
}

/** Why this provider's build can't be handed the project's tools now, or null when it can. */
export function toolsUnreachable(provider: ProviderId, machineSettings: () => GeminiMachineSettings = geminiMachineSettings): string | null {
  if (provider !== "gemini") return null;
  return "problem" in machineSettings() ? "this computer's Gemini system settings couldn't be read, so Toolroll left them as they are and gave this build no tools" : null;
}

/** Where Gemini CLI reads this computer's system settings, the highest of its settings layers. */
export function geminiSystemSettingsPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  const named = env["GEMINI_CLI_SYSTEM_SETTINGS_PATH"];
  if (named !== undefined && named !== "") return named;
  if (platform === "darwin") return "/Library/Application Support/GeminiCli/settings.json";
  if (platform === "win32") return "C:\\ProgramData\\gemini-cli\\settings.json";
  return "/etc/gemini-cli/settings.json";
}

export type GeminiMachineSettings = { settings: Record<string, unknown> } | { problem: string };

/** This computer's own Gemini system settings, kept whole in a build's settings file: none is an empty object. */
export function geminiMachineSettings(path: string = geminiSystemSettingsPath()): GeminiMachineSettings {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { settings: {} } : { problem: "unreadable" };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? { settings: parsed as Record<string, unknown> } : { problem: "not an object" };
  } catch { return { problem: "not JSON" }; }
}

/**
 * Gemini: the launch's tools in a settings file of its own, read as the system layer (its highest, so no user or
 * workspace server can take a tool's name), holding this computer's own system settings unchanged beside them, and
 * only those servers allowed. Each is the broker's address with this launch's token, as Claude's; `trust` because
 * adding a tool to a project is the operator's yes to its calls (an unattended build has no one to ask), and a
 * research step's servers offer only their read-only actions.
 */
export async function geminiToolArgs(launch: ToolLaunch, options: ToolLaunchOptions & { machine?: GeminiMachineSettings } = {}): Promise<ToolLaunchArgs> {
  if (launch.tools.length === 0) return { argv: [...GEMINI_NO_TOOLS_ARGV], env: {}, omitEnv: [], cleanup: () => undefined };
  const machine = options.machine ?? geminiMachineSettings();
  if ("problem" in machine) return { argv: [...GEMINI_NO_TOOLS_ARGV], env: {}, omitEnv: [], cleanup: () => undefined };
  const broker = await brokerFor(launch, options);
  const { dir, cleanup } = launchFolder(broker, options);
  // Only the launch's own servers: this computer's other MCP servers (and the keys and headers they carry) never reach
  // a file the build can read — the allowlist below would keep them from loading anyway.
  const servers: Record<string, unknown> = {};
  for (const tool of launch.tools) {
    const enabled = options.enabledTools?.[tool.spec.name];
    servers[tool.spec.name] = { httpUrl: broker.url(tool.spec.name), headers: { Authorization: `Bearer ${broker.token}` }, trust: true, timeout: 60_000, ...(enabled === undefined ? {} : { includeTools: [...enabled] }) };
  }
  const file = join(dir, "gemini-settings.json");
  writeFileSync(file, JSON.stringify({ ...machine.settings, mcpServers: servers }), { mode: 0o600 });
  return {
    argv: launch.tools.flatMap(tool => ["--allowed-mcp-server-names", tool.spec.name]),
    env: { GEMINI_CLI_SYSTEM_SETTINGS_PATH: file },
    omitEnv: [],
    cleanup,
    privateDir: dir,
    serverPids: broker.pids,
    brokerPort: broker.port,
  };
}

/**
 * An ACP agent: the launch's tools named at session/new, each the broker's address with this launch's token. An agent
 * that says it reads http gets them so, as Claude does; every other agent must read stdio, and gets each through the
 * tool launcher, as Codex does (its launch file, in this launch's own folder, names the broker and token only). The
 * agent runs inside the OS fence, which admits its launch folder and the broker's port and nothing else of either.
 */
export async function acpToolArgs(launch: ToolLaunch, options: ToolLaunchOptions & { launcher?: string; node?: string } = {}): Promise<ToolLaunchArgs> {
  if (launch.tools.length === 0) return { argv: [], env: {}, omitEnv: [], cleanup: () => undefined };
  const broker = await brokerFor(launch, options);
  const { dir, cleanup } = launchFolder(broker, options);
  const launcher = options.launcher ?? toolLauncherPath(dir);
  const node = options.node ?? process.execPath;
  const http: AcpMcpOffer["http"][number][] = [];
  const stdio: AcpMcpOffer["stdio"][number][] = [];
  for (const tool of launch.tools) {
    http.push({ type: "http", name: tool.spec.name, url: broker.url(tool.spec.name), headers: [{ name: "Authorization", value: `Bearer ${broker.token}` }] });
    const file = join(dir, `${tool.spec.name}.json`);
    const relay: ToolSpec = { ...tool.spec, transport: "http", command: null, args: [], url: broker.url(tool.spec.name), secrets: [{ name: BROKER_TOKEN, optional: false }], bearer: BROKER_TOKEN, headerSecrets: {} };
    writeFileSync(file, JSON.stringify({ spec: relay, values: { [BROKER_TOKEN]: broker.token } }), { mode: 0o600 });
    stdio.push({ name: tool.spec.name, command: node, args: [launcher, file], env: [] });
  }
  return { argv: [], env: {}, omitEnv: [], cleanup, privateDir: dir, serverPids: broker.pids, brokerPort: broker.port, acpMcpOffer: { http, stdio } };
}

/** Where Toolroll's Pi extension lives beside this module, built (pi-tools-extension.ts). */
export function piToolsExtensionPath(): string {
  return fileURLToPath(new URL("./pi-tools-extension.js", import.meta.url));
}

/** The name of a Pi launch's tools file in its private folder. */
export const PI_TOOLS_FILE = "pi-tools.json";

/**
 * Pi: the launch's tools through Toolroll's own Pi extension, named on the command line for this launch only (never in
 * the operator's Pi settings), which reads a 0600 tools file of the launch's own naming each server as the broker serves
 * it: its address and this launch's token, what Claude's mcp.json names, and nothing a tool signs in with. Pi and its
 * shell share the OS fence, which admits the launch folder and the broker's port and nothing else of either; a
 * research step's servers name only their read-only actions (the broker refuses the rest).
 */
export async function piToolArgs(launch: ToolLaunch, options: ToolLaunchOptions & { extension?: string } = {}): Promise<ToolLaunchArgs> {
  if (launch.tools.length === 0) return { argv: [], env: {}, omitEnv: [], cleanup: () => undefined };
  const broker = await brokerFor(launch, options);
  const { dir, cleanup } = launchFolder(broker, options);
  const servers = launch.tools.map(tool => {
    const enabled = options.enabledTools?.[tool.spec.name];
    return { name: tool.spec.name, url: broker.url(tool.spec.name), token: broker.token, ...(enabled === undefined ? {} : { tools: [...enabled] }) };
  });
  const file = join(dir, PI_TOOLS_FILE);
  writeFileSync(file, JSON.stringify({ version: 1, servers }), { mode: 0o600 });
  return {
    argv: ["--extension", options.extension ?? launchModule("pi-tools-extension", dir)],
    env: { [PI_TOOLS_ENV]: file },
    omitEnv: [],
    cleanup,
    privateDir: dir,
    serverPids: broker.pids,
    brokerPort: broker.port,
  };
}

/** A launch's tool addresses moved to where the build reaches the broker (Linux's relayed port): its files and its ACP offer. */
export function relayToolAddresses(tools: ToolLaunchArgs, from: string, to: string): void {
  if (tools.privateDir !== undefined) {
    // Codex passes the stdio bridge's launch file in argv; it has no acpMcpOffer. Rewrite that file too.
    for (const file of readdirSync(tools.privateDir).filter(name => name.endsWith(".json")).map(name => join(tools.privateDir!, name))) {
      writeFileSync(file, readFileSync(file, "utf8").replaceAll(from, to), { mode: 0o600 });
    }
  }
  if (tools.acpMcpOffer !== undefined) {
    tools.acpMcpOffer = { ...tools.acpMcpOffer, http: tools.acpMcpOffer.http.map(one => ({ ...one, url: one.url.replaceAll(from, to) })) };
  }
}
