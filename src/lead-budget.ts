/**
 * Fixed-context budget gate for the Lead agent (Wave 1 #5, tightened from +25% to +5% hard CI ceiling).
 *
 * Measures the REAL composed wire prefixes produced by `composeLeadRequest` (direct Anthropic core, direct Anthropic
 * deferred full-registry, OpenRouter Anthropic) and `composeSubscriptionLeadParts` + `subscriptionLeadSessionOutputSchema`
 * before the first dynamic breakpoint (contract + directions + tool schemas + wire wrappers/envelopes), and pins
 * every ceiling at today's measured size +5% so silent prefix bloat in any composer or schema fails CI immediately.
 */
import { Buffer } from "node:buffer";
import { deterministicJson } from "./canonical-json.js";
import { composeLeadRequest, LEAD_USE_TOOL, type LeadToolSchema } from "./converse.js";
import { composeSubscriptionLeadParts, subscriptionLeadSessionOutputSchema } from "./subscription-chat.js";

export const LEAD_BUDGET_MULTIPLIER = 1.05;

/** Measured baselines (UTF-8 bytes, real composed wire prefixes + components) as of 2026-12-20, when reading code
 * (core) and the web and public GitHub (found on demand) joined the Lead's tools. The three full-registry baselines were
 * measured again when the six Page tools (found on demand) joined. The contract and every prefix that carries it were
 * measured again on 2026-12-27, when the contract went from 17,098 to 6,540 bytes; the core schemas and the prefixes that
 * carry only them, the same day, when the core went from 45 tools to 30 (31 since list_decisions stayed). */
export const LEAD_BUDGET_BASELINES = Object.freeze({
  contractBytes: 6_540,
  coreToolSchemasBytes: 23_179,
  fixedPrefixBytes: 29_719,
  fullRegistryBytes: 102_111,
  /** Real `composeLeadRequest` (Anthropic core-only cached) `system` + `tools` prefix before `messages`. */
  directAnthropicCorePrefixBytes: 30_180,
  /** Real `composeLeadRequest` (Anthropic deferred-tools full-registry cached) `system` + `tools` prefix before `messages`. */
  directAnthropicDeferredPrefixBytes: 114_240,
  /** Real `composeLeadRequest` (OpenRouter Anthropic cached) `messages[0]` system + OpenAI `tools` wrapper before user turns. */
  openRouterCorePrefixBytes: 31_107,
  /** Real `composeSubscriptionLeadParts` static `systemPrompt` + any prefix before `DATA:\n` (directions + protocol + core tools). */
  subscriptionPrefixBytes: 30_610,
  /** Real `subscriptionLeadSessionOutputSchema` JSON schema envelope sent on every live subscription Lead session (updated for rm-157 `report_harness_problem`). */
  subscriptionOutputSchemaBytes: 2_159,
  /** Longest core tool description baseline (`remember` at 778 B). */
  toolDescriptionBytes: 778,
} as const);

/** Known deferred tools whose descriptions currently carry domain guides (capped at the same +5% hard line). */
const DEFERRED_TOOL_DESCRIPTION_BASELINES: Readonly<Record<string, number>> = Object.freeze({
  propose_flow: 8_469,
  get_flows: 3_941,
  propose_subagent: 2_466,
  show_card: 1_398,
});

function hardBudgetCeiling(baseline: number, multiplier: number = LEAD_BUDGET_MULTIPLIER): number {
  return Math.ceil(baseline * multiplier);
}

export function approxTokens(bytes: number): number {
  return Math.ceil(bytes / 4);
}

type LeadFixedContextMeasurement = {
  contractBytes: number;
  coreToolSchemasBytes: number;
  fixedPrefixBytes: number;
  fullRegistryBytes: number;
  directAnthropicCorePrefixBytes: number;
  directAnthropicDeferredPrefixBytes: number;
  openRouterCorePrefixBytes: number;
  subscriptionPrefixBytes: number;
  subscriptionOutputSchemaBytes: number;
};

type LeadBudgetOptions = {
  standingDirections?: string;
};

function measureLeadFixedContext(
  contract: string,
  schemas: readonly LeadToolSchema[],
  coreTools: ReadonlySet<string>,
  options: LeadBudgetOptions = {},
): LeadFixedContextMeasurement {
  const coreSchemas = schemas.filter(one => coreTools.has(one.name));
  const deferredSchemas = schemas.filter(one => !coreTools.has(one.name));
  const allToolsOrdered = [...coreSchemas, ...deferredSchemas];
  const deferredNames = new Set(deferredSchemas.map(one => one.name));
  // Without `tool_addition`, a direct model's fixed list is the core tools and the one that calls a loaded tool.
  const directTools = [...coreSchemas, LEAD_USE_TOOL];
  const directionsOpt = options.standingDirections !== undefined && options.standingDirections !== ""
    ? { standingDirections: options.standingDirections }
    : {};
  const minimalHistory = [{ role: "operator" as const, text: "" }];

  const contractBytes = Buffer.byteLength(contract, "utf8");
  const coreToolSchemasBytes = Buffer.byteLength(deterministicJson(coreSchemas), "utf8");
  const fullRegistryBytes = Buffer.byteLength(deterministicJson(schemas), "utf8");

  // 1. Real direct Anthropic core-tools composed prefix (system + tools before messages).
  const directCoreBody = JSON.parse(composeLeadRequest({
    provider: "anthropic-api",
    model: "claude-sonnet-5",
    key: "",
    system: contract,
    ...directionsOpt,
    dataDocument: "",
    history: minimalHistory,
    tools: directTools,
    cache: { coreTools: directTools.length },
  }).body) as { system: unknown; tools: unknown };
  const directAnthropicCorePrefixBytes = Buffer.byteLength(
    deterministicJson({ system: directCoreBody.system, tools: directCoreBody.tools }, true),
    "utf8",
  );

  // 2. Real direct Anthropic deferred-tools composed prefix (system + full tools registry with defer_loading before messages).
  const directDeferredBody = JSON.parse(composeLeadRequest({
    provider: "anthropic-api",
    model: "claude-opus-5",
    key: "",
    system: contract,
    ...directionsOpt,
    dataDocument: "",
    history: minimalHistory,
    tools: allToolsOrdered,
    cache: { coreTools: coreSchemas.length },
    deferredTools: deferredNames,
  }).body) as { system: unknown; tools: unknown };
  const directAnthropicDeferredPrefixBytes = Buffer.byteLength(
    deterministicJson({ system: directDeferredBody.system, tools: directDeferredBody.tools }, true),
    "utf8",
  );

  // 3. Real OpenRouter Anthropic composed prefix (system message + OpenAI function-calling tools wrapper).
  const openRouterBody = JSON.parse(composeLeadRequest({
    provider: "openrouter-api",
    model: "anthropic/claude-sonnet-5",
    key: "",
    system: contract,
    ...directionsOpt,
    dataDocument: "",
    history: minimalHistory,
    tools: directTools,
    cache: { coreTools: directTools.length },
  }).body) as { messages: unknown[]; tools: unknown };
  const openRouterCorePrefixBytes = Buffer.byteLength(
    deterministicJson({ system: openRouterBody.messages[0], tools: openRouterBody.tools }),
    "utf8",
  );

  // 4. Real subscription composed prefix (static systemPrompt + any userMessage prefix before DATA:\n) + output JSON schema.
  const subParts = composeSubscriptionLeadParts({
    system: contract,
    ...directionsOpt,
    dataDocument: "",
    history: minimalHistory,
    tools: coreSchemas,
    coreToolsCount: coreSchemas.length,
  });
  const dataMarker = subParts.userMessage.indexOf("DATA:\n");
  const beforeData = dataMarker >= 0 ? subParts.userMessage.slice(0, dataMarker) : subParts.userMessage;
  const subscriptionPrefixBytes = Buffer.byteLength(`${subParts.systemPrompt}${beforeData}`, "utf8");
  const subscriptionOutputSchemaBytes = Buffer.byteLength(
    deterministicJson(subscriptionLeadSessionOutputSchema(coreSchemas, schemas)),
    "utf8",
  );

  return {
    contractBytes,
    coreToolSchemasBytes,
    fixedPrefixBytes: contractBytes + coreToolSchemasBytes,
    fullRegistryBytes,
    directAnthropicCorePrefixBytes,
    directAnthropicDeferredPrefixBytes,
    openRouterCorePrefixBytes,
    subscriptionPrefixBytes,
    subscriptionOutputSchemaBytes,
  };
}

type LeadBudgetCheckResult = {
  ok: boolean;
  measured: LeadFixedContextMeasurement;
  ceilings: {
    contractBytes: number;
    coreToolSchemasBytes: number;
    fixedPrefixBytes: number;
    fullRegistryBytes: number;
    directAnthropicCorePrefixBytes: number;
    directAnthropicDeferredPrefixBytes: number;
    openRouterCorePrefixBytes: number;
    subscriptionPrefixBytes: number;
    subscriptionOutputSchemaBytes: number;
    toolDescriptionBytes: number;
  };
  violations: string[];
};

export function checkLeadFixedContextBudget(
  contract: string,
  schemas: readonly LeadToolSchema[],
  coreTools: ReadonlySet<string>,
  multiplier: number = LEAD_BUDGET_MULTIPLIER,
  options: LeadBudgetOptions = {},
): LeadBudgetCheckResult {
  const measured = measureLeadFixedContext(contract, schemas, coreTools, options);
  const ceilings = {
    contractBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.contractBytes, multiplier),
    coreToolSchemasBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.coreToolSchemasBytes, multiplier),
    fixedPrefixBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.fixedPrefixBytes, multiplier),
    fullRegistryBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.fullRegistryBytes, multiplier),
    directAnthropicCorePrefixBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.directAnthropicCorePrefixBytes, multiplier),
    directAnthropicDeferredPrefixBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.directAnthropicDeferredPrefixBytes, multiplier),
    openRouterCorePrefixBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.openRouterCorePrefixBytes, multiplier),
    subscriptionPrefixBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.subscriptionPrefixBytes, multiplier),
    subscriptionOutputSchemaBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.subscriptionOutputSchemaBytes, multiplier),
    toolDescriptionBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.toolDescriptionBytes, multiplier),
  };
  const violations: string[] = [];
  if (measured.contractBytes > ceilings.contractBytes) {
    violations.push(`LEAD_CONTRACT is ${measured.contractBytes} B (ceiling ${ceilings.contractBytes} B)`);
  }
  if (measured.coreToolSchemasBytes > ceilings.coreToolSchemasBytes) {
    violations.push(`LEAD_CORE_TOOLS schemas are ${measured.coreToolSchemasBytes} B (ceiling ${ceilings.coreToolSchemasBytes} B)`);
  }
  if (measured.fixedPrefixBytes > ceilings.fixedPrefixBytes) {
    violations.push(`Lead fixed prefix is ${measured.fixedPrefixBytes} B (ceiling ${ceilings.fixedPrefixBytes} B)`);
  }
  if (measured.fullRegistryBytes > ceilings.fullRegistryBytes) {
    violations.push(`Full tool registry is ${measured.fullRegistryBytes} B (ceiling ${ceilings.fullRegistryBytes} B)`);
  }
  if (measured.directAnthropicCorePrefixBytes > ceilings.directAnthropicCorePrefixBytes) {
    violations.push(`Direct Anthropic composed core prefix is ${measured.directAnthropicCorePrefixBytes} B (ceiling ${ceilings.directAnthropicCorePrefixBytes} B)`);
  }
  if (measured.directAnthropicDeferredPrefixBytes > ceilings.directAnthropicDeferredPrefixBytes) {
    violations.push(`Direct Anthropic composed deferred prefix is ${measured.directAnthropicDeferredPrefixBytes} B (ceiling ${ceilings.directAnthropicDeferredPrefixBytes} B)`);
  }
  if (measured.openRouterCorePrefixBytes > ceilings.openRouterCorePrefixBytes) {
    violations.push(`OpenRouter composed core prefix is ${measured.openRouterCorePrefixBytes} B (ceiling ${ceilings.openRouterCorePrefixBytes} B)`);
  }
  if (measured.subscriptionPrefixBytes > ceilings.subscriptionPrefixBytes) {
    violations.push(`Subscription composed prefix is ${measured.subscriptionPrefixBytes} B (ceiling ${ceilings.subscriptionPrefixBytes} B)`);
  }
  if (measured.subscriptionOutputSchemaBytes > ceilings.subscriptionOutputSchemaBytes) {
    violations.push(`Subscription output schema envelope is ${measured.subscriptionOutputSchemaBytes} B (ceiling ${ceilings.subscriptionOutputSchemaBytes} B)`);
  }
  for (const tool of schemas) {
    const descBytes = Buffer.byteLength(tool.description, "utf8");
    const isCore = coreTools.has(tool.name);
    const override = isCore ? undefined : DEFERRED_TOOL_DESCRIPTION_BASELINES[tool.name];
    const ceiling = override === undefined ? ceilings.toolDescriptionBytes : hardBudgetCeiling(override, multiplier);
    if (descBytes > ceiling) {
      violations.push(`${isCore ? "core" : "deferred"} tool "${tool.name}" description is ${descBytes} B (ceiling ${ceiling} B)`);
    }
  }
  return { ok: violations.length === 0, measured, ceilings, violations };
}
