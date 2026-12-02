/**
 * Fixed-context budget gate for the Lead agent (docs/plans/token-efficiency.md #3).
 *
 * Every Lead step pays for `LEAD_CONTRACT` + `LEAD_CORE_TOOLS`. Each budget below records the measured baseline and
 * enforces a +25% hard CI ceiling so silent prefix bloat (an unreviewed contract paragraph, a sprawling tool
 * description, or a new core tool) fails CI immediately instead of creeping into every reply.
 */
import { Buffer } from "node:buffer";
import { describe, expect, test } from "vitest";
import { LEAD_CONTRACT } from "./lead-contract.js";
import { LEAD_CORE_TOOLS, LEAD_TOOL_SCHEMAS } from "./lead-tools.js";

const HARD_CI_MULTIPLIER = 1.25;
const hardCeiling = (baseline: number): number => Math.ceil(baseline * HARD_CI_MULTIPLIER);
const approxTokens = (bytes: number): number => Math.ceil(bytes / 4);

/** Measured baselines (bytes) from docs/plans/token-efficiency.md. */
const BASELINE = {
  contractBytes: 16_116,
  coreToolSchemasBytes: 27_319,
  fixedPrefixBytes: 43_435,
  fullRegistryBytes: 85_361,
  /** Standard individual tool description baseline (longest core description is `remember` at 778 B). */
  toolDescriptionBytes: 800,
} as const;

/** Known deferred tools whose descriptions currently carry domain guides (tracked for trim in #6; capped at +25%). */
const DEFERRED_DESCRIPTION_BASELINES: Readonly<Record<string, number>> = Object.freeze({
  propose_flow: 8_469,
  get_flows: 3_941,
  propose_subagent: 2_466,
  show_card: 1_398,
});

describe("lead fixed-context budget (+25% hard CI ceiling)", () => {
  const coreSchemas = LEAD_TOOL_SCHEMAS.filter(one => LEAD_CORE_TOOLS.has(one.name));
  const contractBytes = Buffer.byteLength(LEAD_CONTRACT, "utf8");
  const coreBytes = Buffer.byteLength(JSON.stringify(coreSchemas), "utf8");
  const fullBytes = Buffer.byteLength(JSON.stringify(LEAD_TOOL_SCHEMAS), "utf8");

  test("LEAD_CONTRACT stays under its byte and approximate token ceiling", () => {
    const byteCeiling = hardCeiling(BASELINE.contractBytes);
    const tokenCeiling = approxTokens(byteCeiling);
    expect(contractBytes, `LEAD_CONTRACT is ${contractBytes} B (ceiling ${byteCeiling} B)`).toBeLessThanOrEqual(byteCeiling);
    expect(approxTokens(contractBytes), `LEAD_CONTRACT is ~${approxTokens(contractBytes)} tokens (ceiling ${tokenCeiling})`).toBeLessThanOrEqual(tokenCeiling);
  });

  test("LEAD_CORE_TOOLS serialized schemas stay under their byte and approximate token ceiling", () => {
    const byteCeiling = hardCeiling(BASELINE.coreToolSchemasBytes);
    const tokenCeiling = approxTokens(byteCeiling);
    expect(coreBytes, `LEAD_CORE_TOOLS schemas are ${coreBytes} B (ceiling ${byteCeiling} B)`).toBeLessThanOrEqual(byteCeiling);
    expect(approxTokens(coreBytes), `LEAD_CORE_TOOLS schemas are ~${approxTokens(coreBytes)} tokens (ceiling ${tokenCeiling})`).toBeLessThanOrEqual(tokenCeiling);
  });

  test("combined fixed Lead prefix (contract + core schemas) stays under its hard CI ceiling", () => {
    const prefixBytes = contractBytes + coreBytes;
    const byteCeiling = hardCeiling(BASELINE.fixedPrefixBytes);
    const tokenCeiling = approxTokens(byteCeiling);
    expect(prefixBytes, `Lead fixed prefix is ${prefixBytes} B (ceiling ${byteCeiling} B)`).toBeLessThanOrEqual(byteCeiling);
    expect(approxTokens(prefixBytes), `Lead fixed prefix is ~${approxTokens(prefixBytes)} tokens (ceiling ${tokenCeiling})`).toBeLessThanOrEqual(tokenCeiling);
  });

  test("full tool registry stays under its worst-case reservation ceiling", () => {
    const byteCeiling = hardCeiling(BASELINE.fullRegistryBytes);
    expect(fullBytes, `Full tool registry is ${fullBytes} B (ceiling ${byteCeiling} B)`).toBeLessThanOrEqual(byteCeiling);
  });

  test("every individual tool description stays within its per-tool ceiling", () => {
    const defaultCeiling = hardCeiling(BASELINE.toolDescriptionBytes);
    for (const tool of LEAD_TOOL_SCHEMAS) {
      const descBytes = Buffer.byteLength(tool.description, "utf8");
      const isCore = LEAD_CORE_TOOLS.has(tool.name);
      const override = isCore ? undefined : DEFERRED_DESCRIPTION_BASELINES[tool.name];
      const ceiling = override === undefined ? defaultCeiling : hardCeiling(override);
      expect(
        descBytes,
        `${isCore ? "core" : "deferred"} tool "${tool.name}" description is ${descBytes} B (ceiling ${ceiling} B)`,
      ).toBeLessThanOrEqual(ceiling);
    }
  });
});
