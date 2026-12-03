/**
 * Which credential a Direct Chat turn of Claude or Codex runs on, established before it is admitted and pinned for its
 * launch (docs/every-agent-plan.md step 2: Direct Chat honours each agent's subscription / API-key mode as builders do).
 *
 * Stripping the environment's keys (providers.ts buildSanitizedChildEnv) doesn't decide what a CLI signs in with: its
 * saved configuration can still hand it a key (Claude's `apiKeyHelper` or an `env` block in a settings file, Codex's
 * `auth.json` holding an API key, a config.toml routing it to another provider). So, for each turn, with the very
 * environment and folders the turn launches with:
 *
 * - The mode is the builders' own setting, read strictly (keys.ts readAuthModeStrict): a damaged mode file refuses.
 * - **Subscription**: no configuration the launch loads may name another credential (the settings names builders refuse,
 *   plan-login.ts claudeSettingsSignIn; Codex's saved API key or provider routing), and the CLI must say, live, that the
 *   credential it will use is a plan (plan-login.ts livePlanLogin: `claude auth status --json`, `codex login status`,
 *   the proof a plan-pinned fallback builder needs). Anything else is refused in plain words: never read as free.
 * - **API key**: the managed key (stored, then the environment, as builders read it) is handed to exactly this turn's
 *   process under its provider's one variable, and the turn is admitted as priced on that key's identity (the lead's
 *   for the same key). No key, or configuration that would swap in another credential, refuses. A key goes only into a
 *   chat that runs inside Toolroll's sandbox (KEY_CHAT_AGENTS: Claude's), as a build's does: Codex's chat isn't fenced
 *   yet and its shell can read its own environment, so a Codex chat in API-key mode is refused until it is.
 *
 * Gemini's Direct Chat (agy) signs in with its own Google login and takes no key; OpenRouter is its shared key; Pi and
 * the ACP agents sign in their own way (chat-spend.ts classes each).
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { credentialKeyOf } from "../converse.js";
import { PROVIDER_KEY_ENV, readProviderKey } from "../keys.js";
import { claudeSettingsSignIn } from "../plan-login.js";
import { claudeConfigDir, codexHomeDir } from "../provider-home.js";
import type { Billing } from "../spend.js";
import { directChatAuthModeOf } from "./chat-spend.js";

/** How a Claude or Codex turn signs in, as established for its launch. */
export type DirectChatCredential = { source: "subscription" } | { source: "api-key"; envName: string; key: string; credentialKey: string };

/** The live plan proof (plan-login.ts livePlanLogin), or null where a caller's stand-in agent can't answer one. */
export type PlanLoginProof = ((provider: string, binary: string, omitEnv: readonly string[], env: Record<string, string | undefined>) => Promise<Billing | null>) | null;

const NAME: Record<"claude" | "codex", string> = { claude: "Claude", codex: "Codex" };
/** The agents whose Direct Chat runs inside Toolroll's sandbox (fence.ts directChatFence), the only ones a key is handed to. */
const KEY_CHAT_AGENTS: ReadonlySet<string> = new Set(["claude"]);
const SIGN_IN: Record<"claude" | "codex", string> = { claude: "run `claude`, then /login", codex: "run `codex login`" };

/** A key's accounting identity: the lead's own for an Anthropic key (converse.ts), a separate domain for an OpenAI one. */
function keyIdentity(agent: "claude" | "codex", key: string): string {
  return agent === "claude" ? credentialKeyOf("anthropic-api", key) : createHash("sha256").update(`toolroll/direct-chat/v1\u0000openai-api\u0000${key}`).digest("hex");
}

/** A small JSON or TOML file's text; null when it isn't there; unreadable otherwise (never a value in words). */
function textOf(path: string): { text: string } | null | { unreadable: true } {
  try { return { text: readFileSync(path, "utf8").slice(0, 2_000_000) }; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : { unreadable: true }; }
}

/** What in Claude's settings files the launch loads (its own, then this project's) names another sign-in, in words.
 * `plan`: forcing the claude.ai login is what a plan chat wants, so it isn't one. */
function claudeConfigProblem(env: NodeJS.ProcessEnv, home: string, cwd: string, plan: boolean): string | null {
  for (const [file, whose] of [[join(claudeConfigDir(env, home), "settings.json"), "your Claude settings"], [join(cwd, ".claude", "settings.json"), "this project's Claude settings"],
    [join(cwd, ".claude", "settings.local.json"), "this project's local Claude settings"]] as const) {
    const read = claudeSettingsSignIn(file, { planForcedIsFine: plan });
    if ("problem" in read) return `Toolroll couldn't read ${whose} to check how Claude signs in`;
    if (read.keys.length > 0) return `${whose} set how Claude signs in (${read.keys.join(", ")})`;
  }
  return null;
}

/** What in Codex's saved sign-in and configuration (its home's, then this project's) names another credential, in words.
 * `plan`: the saved sign-in must be its ChatGPT plan, not an API key. */
function codexConfigProblem(env: NodeJS.ProcessEnv, home: string, cwd: string, plan: boolean): string | null {
  const codexHome = codexHomeDir(env, home);
  if (plan) {
    const auth = textOf(join(codexHome, "auth.json"));
    if (auth !== null && "unreadable" in auth) return "Toolroll couldn't read Codex's saved sign-in to check it";
    if (auth !== null) {
      let saved: unknown;
      try { saved = JSON.parse(auth.text); } catch { return "Codex's saved sign-in (auth.json) isn't readable JSON"; }
      const fields = saved !== null && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, unknown> : {};
      const key = fields["OPENAI_API_KEY"], mode = typeof fields["auth_mode"] === "string" ? fields["auth_mode"].toLowerCase() : "";
      if ((typeof key === "string" && key.trim() !== "") || /^api[-_]?key$/.test(mode)) return "Codex's saved sign-in holds an API key";
    }
  }
  for (const [file, whose] of [[join(codexHome, "config.toml"), "your Codex settings"], [join(cwd, ".codex", "config.toml"), "this project's Codex settings"]] as const) {
    const read = textOf(file);
    if (read !== null && "unreadable" in read) return `Toolroll couldn't read ${whose} to check how Codex signs in`;
    if (read === null) continue;
    const text = read.text;
    // Tables as Codex reads them: the top level, `profiles.<name>`, `model_providers.<id>` (codexDefaults' reading).
    const tables = new Map<string, Record<string, string>>([["", {}]]);
    let table = "";
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, "").trim();
      const header = /^\[\s*([^\]]+?)\s*\]$/.exec(line);
      if (header !== null) { table = header[1]!.replace(/["']/g, ""); if (!tables.has(table)) tables.set(table, {}); continue; }
      const pair = /^"?([A-Za-z0-9_]+)"?\s*=\s*(.*)$/.exec(line);
      if (pair !== null) tables.get(table)![pair[1]!] = pair[2]!.trim().replace(/^["']|["']$/g, "");
    }
    const top = tables.get("")!, profile = top["profile"] === undefined ? {} : tables.get(`profiles.${top["profile"]}`) ?? {};
    const pick = (name: string): string | undefined => profile[name] ?? top[name];
    const named: string[] = [];
    // The provider it runs on must be OpenAI's own, with no token or key variable of a config's own for it.
    const provider = (pick("model_provider") ?? "openai").toLowerCase();
    if (provider !== "openai") named.push("model_provider");
    const own = tables.get("model_providers.openai") ?? {};
    for (const field of ["experimental_bearer_token", "env_key", "base_url"]) if (own[field] !== undefined) named.push(`model_providers.openai.${field}`);
    if (plan && (pick("preferred_auth_method") ?? "").toLowerCase() === "apikey") named.push("preferred_auth_method");
    if (plan && (pick("forced_login_method") ?? "").toLowerCase() === "api") named.push("forced_login_method");
    if (named.length > 0) return `${whose} set how Codex signs in (${[...new Set(named)].join(", ")})`;
  }
  return null;
}

/** The mode, configuration and key checks (everything but the live proof), as they read now. */
function configuredCredential(agent: "claude" | "codex", input: { env: NodeJS.ProcessEnv; cwd: string; home?: string }): { ok: true; credential: DirectChatCredential } | { ok: false; problem: string } {
  const name = NAME[agent], home = input.home ?? homedir();
  const mode = directChatAuthModeOf(agent, home);
  if (!mode.ok) return { ok: false, problem: `Toolroll can't tell how ${name} chats would be paid for: ${mode.problem}. Nothing was started.` };
  const config = agent === "claude" ? claudeConfigProblem(input.env, home, input.cwd, mode.source === "subscription") : codexConfigProblem(input.env, home, input.cwd, mode.source === "subscription");
  if (mode.source === "api-key") {
    if (!KEY_CHAT_AGENTS.has(agent)) return { ok: false, problem: `${name} is set to its API key in Settings → Agents, and Direct Chat doesn't hand that key to ${name} yet: its chats don't run inside Toolroll's sandbox, where a key would be safe. Switch ${name} to its plan, or chat with OpenRouter. Nothing was started.` };
    if (config !== null) return { ok: false, problem: `${name} is set to its API key in Settings → Agents, but ${config}, so it could bill another account. Remove those settings, then send the message again. Nothing was started.` };
    const envName = PROVIDER_KEY_ENV[agent];
    const key = readProviderKey(agent, home) ?? (process.env[envName]?.trim() || null);
    if (key === null) return { ok: false, problem: `${name} is set to its API key in Settings → Agents, and no key is saved. Save one there, or switch ${name} back to its plan. Nothing was started.` };
    return { ok: true, credential: { source: "api-key", envName, key, credentialKey: keyIdentity(agent, key) } };
  }
  if (config !== null) return { ok: false, problem: `${name} chats on your ${name} plan, but ${config}, so this chat could bill an account Toolroll can't see. Remove those settings, or set ${name} to its API key in Settings → Agents. Nothing was started.` };
  return { ok: true, credential: { source: "subscription" } };
}

/**
 * The credential one turn launches with (this file's header). `env` and `cwd` are the turn's own: the environment it
 * starts from and its clone. `planLogin` proves a plan live; null skips only that proof (a stand-in agent can't answer
 * it), never the configuration checks.
 */
export async function directChatCredentialOf(agent: "claude" | "codex", input: { binary: string; env: NodeJS.ProcessEnv; cwd: string; home?: string; planLogin: PlanLoginProof }): Promise<{ ok: true; credential: DirectChatCredential } | { ok: false; problem: string }> {
  const configured = configuredCredential(agent, input);
  if (!configured.ok || configured.credential.source !== "subscription" || input.planLogin === null) return configured;
  const live = await input.planLogin(agent, input.binary, [], input.env);
  if (live !== "subscription") return { ok: false, problem: `Toolroll couldn't confirm ${NAME[agent]} is signed in to a plan here${live === "api-key" ? " (it's signed in another way)" : ""}, so this chat wasn't started. Sign in with your plan (${SIGN_IN[agent]}), or set ${NAME[agent]} to its API key in Settings → Agents.` };
  return configured;
}

/** Right before the spawn: whether the mode, configuration and key still read as the credential established for this
 * turn (the live proof isn't repeated). A problem in words when they don't. */
export function directChatCredentialHolds(agent: "claude" | "codex", credential: DirectChatCredential, input: { env: NodeJS.ProcessEnv; cwd: string; home?: string }): string | null {
  const now = configuredCredential(agent, input);
  if (!now.ok) return now.problem;
  return JSON.stringify(now.credential) === JSON.stringify(credential) ? null : `How ${NAME[agent]} signs in changed while this chat was starting, so it didn't start. Send the message again.`;
}
