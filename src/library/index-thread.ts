/** A pass owns its connection and never migrates the console's database. */
import { workerData } from "node:worker_threads";
import { openStoreNoMigrate } from "../store.js";
import { indexLibrary } from "./indexer.js";

const { databaseFile, root, repos, home } = workerData as {
  databaseFile: string; root: string; repos: string[]; home: string;
};
const opened = openStoreNoMigrate(databaseFile);
if (!opened.ok) throw new Error(opened.message);
try {
  const allowed = new Set(repos);
  indexLibrary(opened.store,root,repo => allowed.has(repo),() => home);
} finally {
  opened.store.close();
}
