#!/usr/bin/env node
/**
 * Run the head-to-head Lead compare eval suite (rm-87) in offline scripted/CI mode.
 *   npm run build && node scripts/lead-compare-eval.mjs              # scripted/offline CI mode
 *   npm run build && node scripts/lead-compare-eval.mjs --json       # JSON report
 *
 * Real-mode comparisons are disabled until spend gating is redesigned.
 */
import { writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
if (argv.includes("--real") || argv.includes("--allow-paid")) {
  process.stderr.write("real-mode comparisons are disabled until spend gating is redesigned\n");
  process.exit(2);
}
const { parseCompareArms, renderCompareReportLines, runLeadCompareEval } = await import("../dist/lead-compare-eval.js");
const json = argv.includes("--json");
const valueOf = (flag) => {
  const idx = argv.indexOf(flag);
  return idx >= 0 ? argv[idx + 1] : undefined;
};
const kRaw = valueOf("--k");
const k = kRaw === undefined ? 1 : Number(kRaw);
const arms = parseCompareArms(valueOf("--arms"));
if (arms === null) {
  console.error("Invalid --arms value. Use a comma list of: lead,claude,codex,neon");
  process.exit(2);
}
const casesRaw = valueOf("--case");
const cases = casesRaw === undefined ? undefined : casesRaw.split(",").filter(Boolean);
const out = valueOf("--out");

const report = await runLeadCompareEval({ mode: "scripted", arms, ...(cases === undefined ? {} : { cases }), k });
if (out !== undefined) writeFileSync(out, JSON.stringify(report, null, 2), { mode: 0o600 });
if (json) console.log(JSON.stringify(report, null, 2));
else console.log(renderCompareReportLines(report).join("\n"));
