/** What an agent's own status command said, as facts. No other output leaves this function. */
import type { ProviderId } from "./contracts/provider.js";
import type { ExecResult } from "./exec.js";
import type { ProviderConnection } from "./provider-connection.js";

export function signInFacts(provider: ProviderId, result: ExecResult, now = new Date()): ProviderConnection { // wall-clock: only callers without a clock of their own use it
  const base = { mode: "subscription" as const, checkedAt: now.toISOString() };
  if (result.notFound) return { ...base, state: "not-installed" };
  if (result.timedOut) return { ...base, state: "unverified", timedOut: true };
  if (result.code === 127) return { ...base, state: "unverified", launchIssue: "command-not-found" };
  if (provider === "claude") {
    try {
      const value = JSON.parse(result.stdout) as Record<string, unknown> | null;
      if (value?.loggedIn === false && (result.code === 0 || result.code === 1)) return { ...base, state: "signed-out" };
      if (value?.loggedIn !== true || result.code !== 0) return { ...base, state: "unverified" };
      const email = typeof value.email === "string" && value.email.length <= 254 && /^[\x21-\x7e]+$/.test(value.email) && /^[^\s@<>\x00-\x1f\x7f]+@[^\s@<>\x00-\x1f\x7f]+\.[^\s@<>\x00-\x1f\x7f]+$/.test(value.email) ? value.email : undefined;
      const plans: Record<string, string> = { max: "Max", pro: "Pro", team: "Team", enterprise: "Enterprise" };
      const methods: Record<string, string> = { "claude.ai": "Claude account", api_key: "API key", bedrock: "Amazon Bedrock", vertex: "Google Vertex AI" };
      const plan = typeof value.subscriptionType === "string" && Object.hasOwn(plans, value.subscriptionType) ? plans[value.subscriptionType] : undefined;
      const method = typeof value.authMethod === "string" && Object.hasOwn(methods, value.authMethod) ? methods[value.authMethod] : undefined;
      return { ...base, state: value.authMethod === "claude.ai" ? "connected" : "unverified", ...(email ? { email } : {}), ...(plan ? { plan } : {}), ...(method ? { method } : {}) };
    } catch { return { ...base, state: "unverified" }; }
  }
  if (provider === "codex") {
    const text = `${result.stdout}\n${result.stderr}`;
    if (result.code === 0 && /^Logged in using ChatGPT\s*$/m.test(text)) return { ...base, state: "connected", method: "ChatGPT account" };
    if (result.code === 0 && /^Logged in using an? API key\b/m.test(text)) return { ...base, state: "unverified", method: "API key; subscription sign-in is not verified" };
    if (result.code === 1 && /^Not logged in\s*$/m.test(text)) return { ...base, state: "signed-out" };
  }
  return { ...base, state: "unverified" };
}
