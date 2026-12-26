/**
 * The storage check's child process (protected-storage.ts prepareProtectedStorage): it finds the protected roots, reads
 * Firefox's profiles.ini and walks eligible roots. macOS private roots stay denied without a walk unless Settings explicitly requests one.
 * It writes `at\t<root>` before each walk, `root\t<json>` after each root, and `done\t<answer>`
 * at the end; the parent kills it at its limit and denies unwalked roots whole when the OS sandbox enforces them.
 */
import { Worker } from "node:worker_threads";
import { protectedStorageHere } from "./protected-storage.js";

const request = JSON.parse(process.argv[2] ?? "{}") as { home?: unknown; env?: unknown; platform?: unknown; skipRoots?: unknown; deep?: unknown };
if (typeof request.home !== "string" || typeof request.platform !== "string" || request.env === null || typeof request.env !== "object") process.exit(2);
// A crash skips the parent's exit hook. Watch from another thread because even opening
// a profile can block the main thread. Signal only this helper, never a saved PID.
if (process.platform !== "win32") {
  const parent = Number(process.argv[3] ?? process.ppid);
  if (process.ppid !== parent) process.exit(2);
  new Worker(`
    const { workerData: parent } = require("node:worker_threads");
    setInterval(() => {
      if (process.ppid !== parent) process.kill(process.pid, "SIGKILL");
    }, 1000);
  `, { eval: true, workerData: parent, env: {} }).unref();
}
const env = Object.fromEntries(Object.entries(request.env as Record<string, unknown>).filter((one): one is [string, string] => typeof one[1] === "string"));
const skipRoots = Array.isArray(request.skipRoots) ? new Set(request.skipRoots.filter((one): one is string => typeof one === "string")) : undefined;
const answer = protectedStorageHere(
  request.home,
  env,
  request.platform as NodeJS.Platform,
  () => {},
  undefined,
  root => { process.stdout.write(`at\t${JSON.stringify(root)}\n`); },
  {
    deep: request.deep === true,
    ...(skipRoots === undefined ? {} : { skipRoots }),
    onRoot: entry => { process.stdout.write(`root\t${JSON.stringify(entry)}\n`); },
  },
);
process.stdout.write(`done\t${JSON.stringify(answer)}\n`);
