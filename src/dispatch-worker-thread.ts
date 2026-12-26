/**
 * Entry point for the dedicated off-loop TS Dispatch, Landed-Branch Deletion, Review Beat & ACP Check
 * worker thread (`src/dispatch-worker.ts`).
 */
import { parentPort, workerData } from "node:worker_threads";
import type { DispatchWorkerStart } from "./dispatch-worker.js";
import { hostDispatchWorker } from "./operate.js";
import "./operate-services.js";

if (parentPort === null) throw new Error("The dispatch worker thread is started by the worker, never on its own.");
hostDispatchWorker(parentPort, workerData as DispatchWorkerStart);
