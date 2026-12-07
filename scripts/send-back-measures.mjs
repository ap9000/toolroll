#!/usr/bin/env node
/**
 * Review rounds and send-back revision build times, before and after send-backs resume the builder's session
 * (src/send-back-resume.ts sendBackMeasures). Reads the store alone, opened read-only; changes nothing. Needs
 * `npm run build`.
 *
 *   node scripts/send-back-measures.mjs [--db <orders.db>] [--since <date>] [--until <date>] [--json]
 *
 * The database defaults to $XDG_CONFIG_HOME/standing-orders/orders.db (else ~/.config/…); the range to the last 30
 * days. Run it now for the baseline and again once resumed revisions have accrued.
 */
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { sendBackMeasures } from "../dist/send-back-resume.js";

const args = process.argv.slice(2);
const flag = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const db = flag("--db") ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "standing-orders", "orders.db");
const until = flag("--until") === undefined ? new Date() : new Date(flag("--until"));
const since = flag("--since") === undefined ? new Date(until.getTime() - 30 * 86_400_000) : new Date(flag("--since"));
if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) {
  console.error("--since and --until take a date, such as 2026-12-01");
  process.exit(2);
}

const handle = new DatabaseSync(db, { readOnly: true });
let measured;
try { measured = sendBackMeasures({ handle }, { since, until }); } finally { handle.close(); }

if (args.includes("--json")) {
  console.log(JSON.stringify(measured, null, 2));
} else {
  const minutes = ms => (ms === null ? "—" : `${(ms / 60_000).toFixed(1)} min`);
  console.log(`Send-backs from ${measured.since} to ${measured.until}`);
  console.log(`Task families sent back: ${measured.families.length}; send-backs per family: ${measured.meanSendBacksPerFamily ?? "—"}`);
  for (const one of measured.families) console.log(`  ${one.root.padEnd(28)} ${one.sendBacks}`);
  for (const [kind, label] of [["resumed", "Resumed session"], ["new", "Fresh session"]]) {
    const s = measured.summary[kind];
    console.log(`${label}: ${s.builds} revision builds, median ${minutes(s.medianMs)}, mean ${minutes(s.meanMs)}`);
  }
  for (const one of measured.revisions) console.log(`  #${String(one.run).padEnd(6)} ${one.taskId.padEnd(28)} ${(one.session === "new" ? "fresh" : one.session).padEnd(8)} ${minutes(one.ms)}`);
}
