/**
 * Experiment (db-lock lab, not product code): runs the console and worker roles (roles.ts) together against a fresh
 * copy of a database snapshot, once per scenario, and prints the worker's event-loop stalls, lock wait and dispatch
 * latency next to the console's write-lock holds.
 *   npx tsx scripts/db-lock-lab/harness.ts <snapshot-dir> <run-ms> <scenario> [<scenario> ...]
 * <snapshot-dir> holds orders.db (a `.backup` of the live database), repos.json and an empty evidence/. Never the
 * live state folder. A scenario is console=<0150|fixed>,worker=<sync|async|thread|thread-async|ipc>[,tune=normal].
 */
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const [snapshot, runMsText, ...scenarios] = process.argv.slice(2);
if (snapshot === undefined || snapshot.includes("/.config/standing-orders")) throw new Error("pass a scratch snapshot directory");
const runMs = Number(runMsText);
const roles = fileURLToPath(new URL("./roles.ts", import.meta.url));

function runRole(role: string, db: string, envs: Record<string, string>): Promise<Record<string, unknown>[]> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--import", "tsx", roles, role, db], { env: { ...process.env, ...envs, NODE_NO_WARNINGS: "1" }, stdio: ["ignore", "pipe", "inherit"] });
    let out = "";
    child.stdout.on("data", chunk => { out += String(chunk); });
    child.on("error", fail);
    child.on("exit", () => done(out.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line) as Record<string, unknown>)));
  });
}

const rows: Record<string, unknown>[] = [];
for (const scenario of scenarios) {
  const options = Object.fromEntries(scenario.split(",").map(part => part.split("=") as [string, string]));
  const dir = join(snapshot, "..", `run-${scenario.replace(/[^a-z0-9]+/gi, "-")}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "evidence"), { recursive: true });
  copyFileSync(join(snapshot, "orders.db"), join(dir, "orders.db"));
  symlinkSync(join(snapshot, "repos.json"), join(dir, "repos.json"));
  // A realistic snapshot (fixture.ts): its evidence and checkouts are shared read-mostly between runs; git's views and
  // locks go to a home of the run's own, never the person's.
  const realistic = existsSync(join(snapshot, "fixture", "worktrees"));
  if (realistic) { rmSync(join(dir, "evidence"), { recursive: true, force: true }); symlinkSync(join(snapshot, "evidence"), join(dir, "evidence")); }
  mkdirSync(join(dir, "home"), { recursive: true });
  const envs = { LAB_RUN_MS: String(runMs), LAB_CONSOLE: options.console ?? "0150", LAB_WORKER: options.worker ?? "sync", ...(options.tune ? { LAB_TUNE: options.tune } : {}), ...(options.phases ? { LAB_PHASES: "1" } : {}), LAB_T0: String(Date.now()), HOME: join(dir, "home"),
    ...(realistic ? { LAB_FIXTURE_POOL: join(snapshot, "fixture", "worktrees") } : {}) };
  const db = join(dir, "orders.db");
  const [consoleEvents, workerEvents, sweepEvents] = await Promise.all([runRole("console", db, envs), runRole("worker", db, envs), realistic ? runRole("sweep", db, envs) : Promise.resolve([])]);
  const holders = consoleEvents.filter(e => typeof e.by === "string").map(e => `${Math.round(e.hold as number)}ms ${String(e.by).slice(0, 300)}`);
  const holdList = consoleEvents.filter(e => typeof e.hold === "number").map(e => e.hold as number).sort((a, b) => a - b);
  const passes = consoleEvents.filter(e => typeof e.pass === "number").map(e => e.pass as number);
  const result = workerEvents.find(e => e.result === true) ?? { error: "no worker result" };
  const row = { scenario, ...result, consoleHoldMaxMs: Math.round(holdList.at(-1) ?? 0), consoleHoldP99Ms: Math.round(holdList[Math.floor(holdList.length * 0.99)] ?? 0),
    consoleHeldMs: Math.round(holdList.reduce((a, b) => a + b, 0)), consolePasses: passes.length, consoleErrors: consoleEvents.filter(e => e.error !== undefined).length, consoleError: String(consoleEvents.find(e => e.error !== undefined)?.error ?? "").slice(0, 120),
    consoleLag: consoleEvents.find(e => e.consoleLag !== undefined)?.consoleLag ?? null,
    plans: consoleEvents.filter(e => typeof e.plan === "number").map(e => Math.round(e.plan as number)),
    sweep: sweepEvents.find(e => e.sweep === true) ?? null, consoleHoldsOver100ms: holders.length, consoleTopHolders: holders.slice(0, 5) };
  rows.push(row);
  console.log(JSON.stringify(row));
  rmSync(dir, { recursive: true, force: true });
}
