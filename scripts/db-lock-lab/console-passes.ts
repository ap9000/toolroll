/**
 * Experiment (db-lock lab): times the console's periodic writers against a COPY of the live database.
 *   npx tsx scripts/db-lock-lab/console-passes.ts <copy-dir> [passes]
 * The copy dir holds orders.db (+ repos.json, an empty evidence/). Never point it at the live state folder.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { holds, labelled, summary } from "./holds.js";
import { openStore } from "../../src/store.js";
const { runLeadFollowPass } = process.env.LAB_CONSOLE === "b2" ? await import("./lead-follow-b2.js") : process.env.LAB_CONSOLE === "0150" ? await import("./lead-follow-0150.js") : await import("../../src/lead-follow.js");

const dir = process.argv[2];
if (dir === undefined || dir.includes("/.config/standing-orders")) throw new Error("pass a scratch copy directory");
const passes = Number(process.argv[3] ?? 5);
const store = openStore(join(dir, "orders.db"));
const repos = (JSON.parse(readFileSync(join(dir, "repos.json"), "utf8")) as { repos: string[] }).repos;
const evidenceRoot = join(dir, "evidence");

for (let i = 0; i < passes; i++) {
  // Something always moved on the live service (the worker writes every few seconds): the scan runs every pass.
  (store as unknown as { transact: (f: () => void) => void; bumpWake: () => void }).transact(() => (store as unknown as { bumpWake: () => void }).bumpWake());
  const started = performance.now();
  await labelled("lead follow pass", () => runLeadFollowPass({ store, repos: () => repos, evidenceRoot, provider: () => null }));
  console.log(`pass ${i}: ${Math.round(performance.now() - started)} ms; holds ${holds.filter(h => h.label === "lead follow pass").slice(-5).map(h => Math.round(h.ms)).join(",")}`);
}
console.log(JSON.stringify(summary(), null, 1));
store.close();
