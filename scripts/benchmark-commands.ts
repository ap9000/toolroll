// Run with node --experimental-strip-types scripts/benchmark-commands.ts
import { rank } from "../src/browser/commands/rank.ts";

const names = ["Réparer les factures", "Review plan", "Open Library", "研究を続ける", "Пример", "Déployer à Montréal", "Fix login", "模型"];
const entries = Array.from({ length: 2000 }, (_, index) => ({
  key: "task:" + index, title: names[index % names.length]! + " #" + index,
  sub: "Payments · North America · Ready for review", weight: index % 5,
  aliases: "issue-" + index + "|/review|receipts",
}));
const queries = ["", "réparer", "model", "issue-139", "/review", "研究", "montreal", "ready login", "模型", "nothing-matches"];
function measure(query: string) {
  const start = performance.now();
  const hits = rank(entries, query);
  return { query, ms: performance.now() - start, count: hits.length };
}
const cold = measure("review");
const first = queries.map(measure);
const warm = Array.from({ length: 120 }, (_, index) => measure(queries[index % queries.length]!));
const sorted = warm.map(row => row.ms).sort((a, b) => a - b);
const percentile = (pct: number) => sorted[Math.ceil(pct * sorted.length) - 1];
console.log(JSON.stringify({ entries: entries.length, p50: percentile(.5), p95: percentile(.95), cold, first, warm }, null, 2));
