import type { Store } from "../store.js";
import { application, applications, readTerm } from "./term.js";
import { transition } from "./lifecycle.js";

export function computerSettings(store: Store, repo: string, who: string, problem: string | null = null) {
  if (!store.isInstanceOperator(who) || store.isDemo()) return null;
  const db = store.handle;
  return {
    problem,
    apps: application.options.map(id => ({ id, name: applications[id], allowed: !!db.prepare("SELECT 1 FROM computer_use_app WHERE bundle_id=?").get(id) })),
    enabled: !!db.prepare("SELECT 1 FROM computer_use_project WHERE repo=?").get(repo),
    open: !!repo && store.projectNetwork(repo).mode === "open",
  };
}

/** Exactly one explicit change. The caller supplies its proof inside this transaction.
 * Removing and later restoring a setting cannot revive a previous launch. */
export function changeComputerPolicy(store: Store, who: string, repo: string, app: string, action: string, now: Date, prove: () => boolean) {
  return store.transact(() => {
    const settings = computerSettings(store, repo, who);
    if (!settings || (action !== "add" && action !== "remove")) return "Sign in as an operator to change computer use.";
    const add = action === "add", project = app === "";
    const item = settings.apps.find(one => one.id === app);
    if (project ? !repo || !store.accountCanAccess(who, repo) : !item) return "Choose a listed app or project.";
    if (project && add && settings.open) return "Computer use is unavailable because Toolroll can’t restrict network access.";
    if ((item?.allowed ?? settings.enabled) === add) return "This setting changed. Reload the page.";
    if (add && !prove()) return "Check your password and try again.";
    const db = store.handle;
    if (add) {
      db.prepare(project ? "INSERT INTO computer_use_project VALUES (?,?,?)" : "INSERT INTO computer_use_app VALUES (?,?,?)")
        .run(project ? repo : app, who, now.toISOString());
    } else {
      db.prepare(project ? "DELETE FROM computer_use_project WHERE repo=?" : "DELETE FROM computer_use_app WHERE bundle_id=?").run(project ? repo : app);
      for (const row of db.prepare("SELECT launch_id,repo,terms_json FROM computer_use_launch WHERE state='active'").all()) {
        const term = readTerm(row["terms_json"]);
        if (project ? row["repo"] === repo : !term || term.apps.some(id => id === app)) {
          transition(store, String(row["launch_id"]), project ? "project_disabled" : "app_removed", now);
        }
      }
    }
    store.recordAction({ at: now.toISOString(), actor: who, repo: project ? repo : null, taskId: null, runId: null,
      action: "Computer use", source: "policy", outcome: add ? "allowed" : "removed", detail: item?.name ?? "Project" });
    return null;
  });
}
