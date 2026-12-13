// Publish only the measurements. Local checkout paths in the raw report stay private.
import { readFileSync, writeFileSync } from "node:fs";

const read = path => JSON.parse(readFileSync(path, "utf8"));
if (!process.argv[2]) throw Error("Usage: node scripts/speed-docs.mjs <speed-compare.json>");
const { at, builds, samples, tasks, rows, calibration } = read(process.argv[2]);
const { resources } = read("test/perf/speed-ceilings.json");
const { ceilings } = read("test/perf/wire-ceilings.json");
if (!calibration.stable || samples < 10) throw Error("Use a stable comparison with at least ten rounds.");
const pages = Object.keys(resources);
const metric = { firstPaint: "First paint", firstInteractive: "Ready for input", repeatPaint: "Return visit" };
const profiles = { slow: "Slow", recent: "Recent" };
const protocols = { h1: "HTTP/1.1", h2: "HTTP/2" };
const count = n => n.toLocaleString("en-US");
const pair = row => [row.baseMs, row.candidateMs].map(n => n.toFixed(1).replace(/\.0$/, "")).join(" → ");
function timing(page, name) {
  const matches = rows.filter(r => r.page === page && r.profile === "slow" && r.protocol === "h1" && r.metric === name);
  if (matches.length !== 1) throw Error(`Missing or duplicate measurement for ${page} ${name}`);
  return pair(matches[0]);
}
const regressions = rows.filter(r => r.verdict === "REGRESSION");
const wire = Object.entries(ceilings).filter(([key]) => key.endsWith(" · document | Brotli bytes"));
writeFileSync("docs/speed.md", `# How fast does Toolroll open?

On the slow phone profile, Work first showed content in **${timing("Work","firstPaint")} ms** and was ready for input in **${timing("Work","firstInteractive")} ms**.

We compared builds **${builds.base.version} → ${builds.candidate.version}** on ${at.slice(0,10)} UTC. These are lab medians in milliseconds. Your phone, connection and projects can change the times.

## Slow phone over HTTP/1.1

| Page | First paint | Ready for input | Return visit |
|---|---:|---:|---:|
${pages.map(page => `| ${page} | ${Object.keys(metric).map(name => timing(page,name)).join(" | ")} |`).join("\n")}

## What got slower

Across both phone profiles and both protocols, ${regressions.length} of ${rows.length} comparisons met the regression threshold.

${regressions.length ? `| Page | Phone | Protocol | Measurement | Median (ms) |
|---|---|---|---|---:|
${regressions.map(r => `| ${r.page} | ${profiles[r.profile]} | ${protocols[r.protocol]} | ${metric[r.metric]} | ${pair(r)} |`).join("\n")}

` : ""}## How we measured

We used Chromium at 390 × 844 with ${count(tasks)} synthetic tasks. For each page, profile and protocol we alternated which build went first over ${samples} rounds. Each round started with an empty cache and repeated the visit with the same cache.

- First paint measures when the browser first showed content. Ready for input includes hydration and the next free turn of the main thread. Return visit measures first contentful paint again.
- The [slow profile](../scripts/speed-measure.mjs) targets 4× CPU slowdown, 60 ms latency and 10/5 Mbps down/up. The recent phone targets 1.5×, 30 ms and 50/20 Mbps. CPU calibration drifted ${(100*calibration.drift).toFixed(1)}% against a ${100*calibration.tolerance}% limit.
- The [comparison](../scripts/speed-stats.mjs) flags a slowdown only when the median rises by more than both 25 ms and 5%, with a Holm-adjusted Mann–Whitney p-value below 0.01. Smaller changes can be noise.

## Transfer limits

These are **limits** used in CI. The [phone budgets](../test/perf/speed-ceilings.json) count the document and styles for paint, then include the scripts needed to take over the page.

| Page | Paint bytes | Critical bytes | Critical requests |
|---|---:|---:|---:|
${pages.map(page => {
  const r = resources[page];
  return `| ${page} | ${count(r.paintBytes)} | ${count(r.criticalBytes)} | ${r.criticalRequests} |`;
}).join("\n")}

The separate [wire test](../test/perf/wire-ceilings.json) caps the Brotli-compressed HTML document alone for each access level.

| Access | Page | Document bytes |
|---|---|---:|
${wire.map(([key, bytes]) => {
  const [access, page] = key.split(" · ");
  return `| ${access} | ${page} | ${count(bytes)} |`;
}).join("\n")}

## Refresh this page

On a quiet machine with both checkouts built, use the [comparison script](../scripts/speed-compare.mjs) and regenerate this page from the saved report and the checked-in budgets.

\`\`\`sh
node scripts/speed-compare.mjs --base ../previous --candidate . --output evidence/speed
node scripts/speed-docs.mjs evidence/speed/speed-compare.json
\`\`\`
`);
