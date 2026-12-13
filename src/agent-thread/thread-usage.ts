import { emptyUsage, parseUsageJson, type DirectChatUsage } from "./providers.js";

/** For display only. The ledger already subtracts earlier session totals. Split cached
 * reads out of that input, tracking each resumed session independently. */
export function threadUsage(rows: Record<string, unknown>[], contextWindow: number | null): DirectChatUsage | null {
  const total = emptyUsage(contextWindow);
  const cache = new Map<string, number>();
  let cost: number | null = 0, measured = false;
  for (const row of rows) {
    const usage = parseUsageJson(row["usage_json"]);
    if (!usage) { cost = null; continue; }
    measured = true;
    const cumulative = row["agent"] === "codex" || row["agent"] === "openrouter";
    const previous = cache.get(String(row["resumed_session"])) ?? 0;
    const reads = cumulative && row["session_in"] !== row["tokens_in"]
      ? Math.max(0, usage.cacheReadTokens - previous) : usage.cacheReadTokens;
    if (row["session_id"]) cache.set(String(row["session_id"]), usage.cacheReadTokens);
    const input = Number(row["tokens_in"] ?? usage.inputTokens);
    total.inputTokens += Math.max(0, input - (cumulative ? reads : row["tokens_in"] != null ? reads + usage.cacheCreationTokens : 0));
    total.cacheReadTokens += reads;
    total.cacheCreationTokens += usage.cacheCreationTokens;
    total.outputTokens += Number(row["tokens_out"] ?? usage.outputTokens);
    total.thinkingTokens += usage.thinkingTokens;
    if (usage.contextTokens > 0) total.contextTokens = usage.contextTokens;
    total.contextWindow = usage.contextWindow ?? total.contextWindow;
    const price = row["state"] === "settled" ? row["settled_microusd"] : null;
    if (typeof price !== "number") cost = null;
    else if (cost !== null) cost += price;
  }
  total.costUsd = cost === null ? null : cost / 1_000_000;
  return measured ? total : null;
}
