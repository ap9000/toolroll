/** A pass owns a read connection and never writes: it posts what it found to the console, which writes it. */
import { parentPort, workerData } from "node:worker_threads";
import { openStoreNoMigrate } from "../store.js";
import { indexLibrary, type Projection } from "./indexer.js";

const { databaseFile, root, repos, home } = workerData as {
  databaseFile: string; root: string; repos: string[]; home: string;
};
const opened = openStoreNoMigrate(databaseFile);
if (!opened.ok) throw new Error(opened.message);
try {
  const allowed = new Set(repos);
  const found: Projection[] = [];
  indexLibrary(opened.store, root, repo => allowed.has(repo), () => home, found);
  parentPort?.postMessage(found);
} finally {
  opened.store.close();
}
