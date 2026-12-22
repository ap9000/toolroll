/**
 * Which harness runs, on which model (provider.ts `AgentSpec`): a provider id and a model id, null for the harness's
 * default. One schema for the pair; `ProviderId` and `AgentSpec` are derived from it. Model ids cross providers
 * ("anthropic/claude-sonnet-4.5", "gpt-5-codex", "opus"): bounded and printable, never leading with a dash (argv
 * safety), and no TOML-hostile characters. That OpenRouter and Gemini need an explicit model runs after parsing.
 *
 * A refusal names its field and never repeats the value it was given: a provider or model field is where a pasted
 * credential would land, and a refusal is shown, logged and sent on.
 */

import { z } from "zod";

/** Every agent id Toolroll knows, Pi among them: each builds tasks and is a Direct Chat agent. A client carries any of
 * them as a plain string. The database's provider and direct_chat_thread CHECKs hold exactly this list
 * (every-agent-schema.ts; a test keeps them equal). */
export const PROVIDER_ID_VALUES = ["claude", "codex", "openrouter", "gemini", "opencode", "cursor", "cline", "qwen", "goose", "antigravity", "grok", "copilot", "kiro", "amp", "droid", "pi"] as const;
export const providerIdSchema = z.enum(PROVIDER_ID_VALUES);

export const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
export const modelIdSchema = z.string().regex(MODEL_ID);

export const agentSpecSchema = z.object({ provider: providerIdSchema, model: modelIdSchema.nullable() });

export type ProviderId = z.infer<typeof providerIdSchema>;
export type AgentSpec = z.infer<typeof agentSpecSchema>;

/** Native reasoning/thinking effort levels sealed into routes and profiles and passed to each CLI natively. */
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export const effortLevelSchema = z.enum(EFFORT_LEVELS);
export type EffortLevel = z.infer<typeof effortLevelSchema>;

export function isEffortLevel(value: unknown): value is EffortLevel {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

/** Normalize an effort level for a provider's native CLI/protocol; null when the provider has no reliable native effort knob. */
export function providerEffort(effort: EffortLevel | null | undefined, provider: ProviderId): EffortLevel | null {
  if (effort == null || !isEffortLevel(effort)) return null;
  // OpenRouter proxies heterogeneous models through Codex without a guaranteed reasoning-effort contract;
  // the Google `gemini` CLI accepts no --effort/--thinking flag.
  if (provider === "openrouter" || provider === "gemini") return null;
  if (provider === "codex") return effort;
  if (provider === "claude") return effort === "ultra" ? "max" : effort;
  // Pi (`--thinking`) and ACP agents (including Antigravity `agy`) top out at `xhigh`.
  return effort === "max" || effort === "ultra" ? "xhigh" : effort;
}

/** Deterministic default effort per phase, tier, and task size (reproducible when sealed into routes and profiles). */
export function defaultEffortFor(
  phase: "plan" | "build" | "repair" | "review",
  tier: "light" | "routine" | "strong" = "routine",
  size?: { size: "small" | "medium" | "large"; risky: boolean } | null,
): EffortLevel {
  if (phase === "repair") return "low";
  if (phase === "review") return tier === "strong" ? "medium" : "low";
  const heavy = tier === "strong" || size?.size === "large" || size?.risky === true;
  if (phase === "plan") return heavy ? "high" : "medium";
  if (heavy) return "high";
  if (tier === "light" || (size?.size === "small" && !size?.risky)) return "low";
  return "medium";
}
