/** The console's background checkout plan, on a thread of its own (checkout-plan-off-loop.ts): each checkout's look walks
 * the repository's .git and the checkout synchronously, whole (teardown-git.ts), so it never runs on the console's loop. */
import { parentPort, workerData } from "node:worker_threads";
import { checkoutPlan } from "./checkout-cleanup.js";
import { openStoreNoMigrate } from "./store.js";
import { WorktreePool } from "./worktree.js";

const job = workerData as { databaseFile: string; poolRoot: string; now: string; manual: boolean };
const opened = openStoreNoMigrate(job.databaseFile);
if (!opened.ok) parentPort!.postMessage({ ok: false, error: opened.message });
else {
  const store = opened.store;
  try {
    const plan = await checkoutPlan(store, new WorktreePool(store, { root: job.poolRoot }), new Date(job.now), { manual: job.manual });
    parentPort!.postMessage({ ok: true, plan });
  } catch (error) {
    parentPort!.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
  } finally { store.close(); }
}
