/**
 * Experiment (db-lock lab): times worker-side database passes that need no folders or processes against a COPY.
 *   npx tsx scripts/db-lock-lab/worker-passes.ts <copy-dir>
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { holds, labelled, summary } from "./holds.js";
import { openStore } from "../../src/store.js";
import { syncAssignmentHandoffs } from "../../src/assignment.js";
import { syncAssignmentStatuses } from "../../src/assignment-status.js";

const dir = process.argv[2]!;
if (dir.includes("/.config/standing-orders")) throw new Error("pass a scratch copy directory");
const store = openStore(join(dir, "orders.db"));
const repos = (JSON.parse(readFileSync(join(dir, "..", "snap", "repos.json"), "utf8")) as { repos: string[] }).repos;
for (let i = 0; i < 4; i++) {
  store.transact(() => store.raw().exec("UPDATE wake SET seq = seq + 1 WHERE id = 1"));
  await labelled("syncAssignmentHandoffs", () => syncAssignmentHandoffs(store, new Date(), repos));
  await labelled("syncAssignmentStatuses", () => syncAssignmentStatuses(store, new Date(), repos));
}
void holds;
console.log(JSON.stringify(summary(), null, 1));
store.close();
