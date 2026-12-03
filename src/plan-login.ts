/**
 * How a CLI says it is signed in, read live, right before a run: the gateway's billing evidence, and the proof a
 * plan-pinned fallback agent needs before it runs (fallback.ts). Only providers listed in PLAN_LOGIN_PROVABLE can be a
 * plan fallback: for any other there is no live proof, so filing and the chain setting refuse it.
 */
import { readFileSync } from "node:fs";
import { run as runCommand } from "./exec.js";
import type { Billing } from "./spend.js";

/** How Codex says it's signed in (`codex login status`): a ChatGPT sign-in is its plan; a key or Bedrock is a key;
 * null when it says neither (not signed in, or it didn't answer). */
export async function codexLoginBilling(binary: string, omitEnv: readonly string[], env?: Record<string, string | undefined>): Promise<Billing | null> {
  try {
    const status = await runCommand(binary, ["login", "status"], { timeoutMs: 15_000, omitEnv, processGroup: true,
      ...(env === undefined ? {} : { env: Object.fromEntries(Object.entries(env).filter((one): one is [string, string] => one[1] !== undefined)) }) });
    const said = `${status.stdout}\n${status.stderr}`;
    // Strict: the status line itself, at the start of a line. A line naming both is never read as a plan.
    if (/^Logged in using ChatGPT\s*$/m.test(said) && !/api key|bedrock/i.test(said)) return "subscription";
    // Anything naming a key or Bedrock is read as a key (never a plan): that only ever narrows.
    return /api key|bedrock/i.test(said) ? "api-key" : null;
  } catch {
    return null;
  }
}

/** Providers whose CLI can say, live and machine-readably, that the credential a run will use is a plan. */
export const PLAN_LOGIN_PROVABLE: ReadonlySet<string> = new Set(["claude", "codex"]);

/**
 * How Claude says it is signed in (`claude auth status --json`), read with the run's own environment so it reads the
 * credential the child will use. Strict: a plan only for a first-party claude.ai login with a named subscription; any
 * other shape, a key, a cloud provider or no answer is not a plan.
 */
export async function claudeLoginBilling(binary: string, omitEnv: readonly string[], env: Record<string, string | undefined>): Promise<Billing | null> {
  try {
    const status = await runCommand(binary, ["auth", "status", "--json"], { timeoutMs: 15_000, omitEnv, processGroup: true,
      env: Object.fromEntries(Object.entries(env).filter((one): one is [string, string] => one[1] !== undefined)) });
    if (status.code !== 0) return null;
    const read: unknown = JSON.parse(status.stdout);
    if (read === null || typeof read !== "object" || Array.isArray(read)) return null;
    const said = read as Record<string, unknown>;
    if (said["loggedIn"] !== true) return null;
    if (said["authMethod"] === "claude.ai" && said["apiProvider"] === "firstParty" && typeof said["subscriptionType"] === "string" && /^[a-z0-9_-]{1,32}$/.test(said["subscriptionType"])) return "subscription";
    return "api-key";
  } catch {
    return null;
  }
}

/** The live plan proof for a provider, or null where none exists (the caller refuses). */
export async function livePlanLogin(provider: string, binary: string, omitEnv: readonly string[], env: Record<string, string | undefined>): Promise<Billing | null> {
  if (provider === "codex") return codexLoginBilling(binary, omitEnv, env);
  if (provider === "claude") return claudeLoginBilling(binary, omitEnv, env);
  return null;
}

// Fixed names only: neither setting values nor arbitrary JSON keys belong in
// diagnostics. The CLI's existing login stays where it is; no config is copied.
const CLAUDE_AUTH_ENV = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_SKIP_BEDROCK_AUTH", "ANTHROPIC_BEDROCK_BASE_URL",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_PROFILE",
  "AWS_REGION", "AWS_DEFAULT_REGION", "AWS_BEARER_TOKEN_BEDROCK", "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION",
  "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_SKIP_VERTEX_AUTH", "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID", "CLOUD_ML_REGION", "GOOGLE_APPLICATION_CREDENTIALS", "GOOGLE_CLOUD_PROJECT",
] as const;

/**
 * The sign-in settings one Claude settings file defines (`apiKeyHelper`, `forceLoginMethod`, and the credential and
 * provider variables of its `env`), by name only: never a value. A file that isn't there, or that a sandbox around
 * Toolroll hides (EPERM, EACCES), defines none. Direct Chat reads the same names (agent-thread/chat-credential.ts).
 */
export function claudeSettingsSignIn(file: string, options: { planForcedIsFine?: boolean } = {}): { keys: string[] } | { problem: "unreadable" | "invalid" | "shape" } {
  let text: string;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "EPERM" || code === "EACCES" ? { keys: [] } : { problem: "unreadable" };
  }
  let settings: unknown;
  try { settings = JSON.parse(text); } catch { return { problem: "invalid" }; }
  if (settings === null || typeof settings !== "object" || Array.isArray(settings)) return { problem: "shape" };
  const value = settings as Record<string, unknown>;
  // `planForcedIsFine`: a launch that loads this file and wants a plan isn't swayed by forcing the claude.ai login.
  const keys = ["apiKeyHelper", "forceLoginMethod"].filter(key => Object.hasOwn(value, key) && !(key === "forceLoginMethod" && options.planForcedIsFine === true && value[key] === "claudeai"));
  const env = value["env"];
  if (env !== null && typeof env === "object" && !Array.isArray(env)) {
    keys.push(...CLAUDE_AUTH_ENV.filter(key => Object.hasOwn(env, key)).map(key => `env.${key}`));
  }
  return { keys };
}
