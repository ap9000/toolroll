import { parentPort } from "node:worker_threads";
import { gitStateKey } from "./canvas-state-key.js";

/** The Canvas's git reads, off the console's thread (canvas-freshness.ts): one job at a time, one answer each. */
parentPort!.on("message", ({ id, repo, pathspecs }: { id: number; repo: string; pathspecs: string[] }) => {
  let key: string | null = null;
  try { key = gitStateKey(repo, pathspecs); } catch { key = null; }
  parentPort!.postMessage({ id, key });
});
