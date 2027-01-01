import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import type { Store } from "./store.js";

// Personal Pages belong to the account, never a project. Keep them beside
// trusted state and out of project discovery, checkout commands and grants.
export function personalPages(store: Store, person: string, create = false) {
  const database = store.databaseFile();
  if (!database || store.isDemo() || !store.isInstanceOperator(person) || !store.databaseFileCurrent()) return null;
  const account = store.handle.prepare("SELECT added_at FROM approver WHERE name=?").get(person);
  if (!account) return null;
  const id = createHash("sha256").update(JSON.stringify(["personal-pages", store.workspaceIdentity().id, person, account["added_at"]])).digest("hex");
  try {
    const path = join(dirname(realpathSync(database)), "personal-pages-" + id);
    if (store.listProjects().some(p => path === p.path || path.startsWith(p.path + sep) || p.path.startsWith(path + sep))) return null;
    let stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat && create) {
      mkdirSync(path, { mode: 0o700 });
      stat = lstatSync(path);
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path ||
      (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)))) return null;
    return { id, path, name: "Personal" };
  } catch { return null; }
}

// Never ask the project snapshot reader for an implicit or unbounded scope.
export function leadSnapshot(store: Store, repos: readonly string[], now: Date): import("./store.js").ChatSnapshot {
  return repos.length ? store.chatSnapshot(repos, now) : {
    repos: [], tasks: [], decisions: [], incidents: [], publications: [],
    tasksSaturated: false, decisionsSaturated: false, incidentsSaturated: false, publicationsSaturated: false,
  };
}
