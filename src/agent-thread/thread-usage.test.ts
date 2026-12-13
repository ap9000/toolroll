import { test, expect } from "vitest";
import { emptyUsage } from "./providers.js";
import { threadUsage } from "./thread-usage.js";

test("thread totals split cached input once across resumed sessions, keep unknown prices unknown", () => {
  const turn = (input: number, cached: number) => ({
    agent: "codex", state: "settled", session_id: "one", session_in: input, tokens_in: input, tokens_out: 4,
    settled_microusd: 500, usage_json: JSON.stringify({ ...emptyUsage(), inputTokens: input, cacheReadTokens: cached }),
  });
  const rows = [turn(100, 60), { ...turn(150, 100), resumed_session: "one", tokens_in: 50 }];
  expect(threadUsage(rows, null)).toMatchObject({ inputTokens: 50, cacheReadTokens: 100, outputTokens: 8, costUsd: 0.001 });
  expect(threadUsage([...rows, { ...turn(40, 20), agent: "claude", settled_microusd: null }], null))
    .toMatchObject({ inputTokens: 70, cacheReadTokens: 120, costUsd: null });
  expect(threadUsage([], null)).toBeNull();
});
