import type { FlowRow } from "./store.js";

/** A workflow the Lead drafted for one person's request. Read from the saved words, so one that no longer validates stays private. */
export function isDrafted(flow: Pick<FlowRow, "definitionJson">): boolean {
  try { return JSON.parse(flow.definitionJson)?.dynamic !== undefined; }
  catch { return flow.definitionJson.includes('"dynamic"'); }
}

/** The same question inside a query, for a list that must not count a drafted workflow. */
export const NOT_DRAFTED = (column: string): string =>
  `CASE WHEN json_valid(${column}) THEN json_type(${column}, '$.dynamic') IS NULL ELSE instr(${column}, '"dynamic"') = 0 END`;

/**
 * Whether this person may see a workflow, on top of its project's access: a drafted one is only its owner's. Every read
 * asks this, and answers a "no" exactly as it answers a number that names nothing. `viewer` null is nobody signed in.
 */
export const seesFlow = (flow: Pick<FlowRow, "definitionJson" | "owner">, viewer: string | null): boolean => !isDrafted(flow) || flow.owner === viewer;

/** A card's place in the ledger, which everyone with the project reads: a drafted workflow by its number alone. */
export const ledgerPlace = (flow: FlowRow, card: number, step: string): string =>
  isDrafted(flow) ? `flow #${flow.id} · card ${card}` : `${flow.name} · card ${card} · ${step}`;
