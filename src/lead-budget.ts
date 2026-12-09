/**
 * Fixed-context budget gate for the Lead agent (Wave 1 #5, tightened from +25% to +5% hard CI ceiling).
 *
 * Every Lead step pays for `LEAD_CONTRACT` + `LEAD_CORE_TOOLS` (and the full registry on fixed-tools direct API).
 * Measuring against deterministic JSON serialization enforces a +5% hard line at today's measured size so silent
 * prefix bloat fails CI immediately.
 */
import { Buffer } from "node:buffer";
import { deterministicJson } from "./canonical-json.js";
import type { LeadToolSchema } from "./converse.js";

export const LEAD_BUDGET_MULTIPLIER = 1.05;

/** Measured baselines (UTF-8 bytes, deterministic JSON serialization) as of 2026-12-09. */
export const LEAD_BUDGET_BASELINES = Object.freeze({
  contractBytes: 16_407,
  coreToolSchemasBytes: 27_189,
  fixedPrefixBytes: 43_596,
  fullRegistryBytes: 89_977,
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
};

function measureLeadFixedContext(
  contract: string,
  schemas: readonly LeadToolSchema[],
  coreTools: ReadonlySet<string>,
): LeadFixedContextMeasurement {
  const coreSchemas = schemas.filter(one => coreTools.has(one.name));
  const contractBytes = Buffer.byteLength(contract, "utf8");
  const coreToolSchemasBytes = Buffer.byteLength(deterministicJson(coreSchemas), "utf8");
  const fullRegistryBytes = Buffer.byteLength(deterministicJson(schemas), "utf8");
  return {
    contractBytes,
    coreToolSchemasBytes,
    fixedPrefixBytes: contractBytes + coreToolSchemasBytes,
    fullRegistryBytes,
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
    toolDescriptionBytes: number;
  };
  violations: string[];
};

export function checkLeadFixedContextBudget(
  contract: string,
  schemas: readonly LeadToolSchema[],
  coreTools: ReadonlySet<string>,
  multiplier: number = LEAD_BUDGET_MULTIPLIER,
): LeadBudgetCheckResult {
  const measured = measureLeadFixedContext(contract, schemas, coreTools);
  const ceilings = {
    contractBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.contractBytes, multiplier),
    coreToolSchemasBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.coreToolSchemasBytes, multiplier),
    fixedPrefixBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.fixedPrefixBytes, multiplier),
    fullRegistryBytes: hardBudgetCeiling(LEAD_BUDGET_BASELINES.fullRegistryBytes, multiplier),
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
