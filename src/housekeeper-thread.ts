/** The housekeeping thread (housekeeper.ts): started only by joinHousekeeper, it runs the worker's reconcile passes with
 * a database connection of its own (operate.ts hostHousekeeping). */
import { parentPort, workerData } from "node:worker_threads";
import type { HousekeeperStart } from "./housekeeper.js";
import { hostHousekeeping } from "./operate.js";
import "./operate-services.js";

if (parentPort === null) throw new Error("The housekeeping thread is started by the worker, never on its own.");
hostHousekeeping(parentPort, workerData as HousekeeperStart);
