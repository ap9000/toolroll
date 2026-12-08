/**
 * checkoutPlan (checkout-cleanup.ts) on a thread of its own with its own database connection, for the console's
 * background checks: looking at ~650 checkouts walks the repository's .git synchronously for each, and those walks stay
 * whole (a pause inside one would let a folder change between being looked at and the decision), so they run where they
 * hold no event loop anyone waits on. Same plan, same reads.
 */
import { Worker } from "node:worker_threads";
import type { CheckoutPlan } from "./checkout-cleanup.js";
import { withoutLeadTokenEnv } from "./names.js";

export function checkoutPlanOffLoop(databaseFile: string, poolRoot: string, now: Date, options: { manual: boolean }): Promise<CheckoutPlan> {
  const workerData = { databaseFile, poolRoot, now: now.toISOString(), manual: options.manual };
  const env = withoutLeadTokenEnv(process.env);
  const worker = import.meta.url.endsWith(".ts")
    ? new Worker(`import('tsx/esm/api').then(tsx => { tsx.register(); return import(${JSON.stringify(new URL("./checkout-plan-thread.ts", import.meta.url).href)}); });`, { eval: true, workerData, env })
    : new Worker(new URL("./checkout-plan-thread.js", import.meta.url), { workerData, env });
  return new Promise((resolve, reject) => {
    let settled = false;
    worker.once("message", (reply: { ok: true; plan: CheckoutPlan } | { ok: false; error: string }) => {
      settled = true;
      if (reply.ok) resolve(reply.plan); else reject(new Error(reply.error));
    });
    worker.once("error", error => { if (!settled) { settled = true; reject(error instanceof Error ? error : new Error(String(error))); } });
    worker.once("exit", code => { if (!settled) { settled = true; reject(new Error(`the checkout plan thread ended (exit ${code})`)); } });
  });
}
