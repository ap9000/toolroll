import { refuse, sha256 } from "../engine-service.js";
import { archiveOf, movedToRoadmapOf, type Store } from "../store.js";

// A display preference cannot issue a command or read an object. Keep only opaque keys, scoped
// by the authenticated account, so losing a project never exposes old titles, paths or task IDs.
export function listPreferences(store: Store, account: string) {
  return Object.fromEntries(store.handle.prepare("SELECT item, state FROM list_preference WHERE account = ?")
    .all(account).map(row => [String(row["item"]), String(row["state"])]));
}

export function setListPreference(store: Store, account: string, item: string, state: string) {
  if (state === "normal") {
    store.handle.prepare("DELETE FROM list_preference WHERE account = ? AND item = ?").run(account, item);
  } else {
    store.handle.prepare(`INSERT INTO list_preference(account,item,state) VALUES (?,?,?)
      ON CONFLICT(account,item) DO UPDATE SET state=excluded.state`).run(account, item, state);
    if (Number(store.handle.prepare("SELECT count(*) AS n FROM list_preference WHERE account = ?").get(account)?.["n"]) > 1000)
      refuse("limit", "Unpin or restore an item first.");
  }
}

// Bind the action to the visible family and its archive state. No implicit unmove from Roadmap.
export function familyStamp(store: Store, task: string, visible: (repo: string | null) => boolean): string | null {
  const family = store.taskFamilyOf(task, null, true);
  if (!family) return null;
  if (family.problem !== null && (family.current.id !== task || family.versions.length !== 1)) return null;
  const versions = [];
  for (const version of family.versions) {
    if (!visible(version.repo) || movedToRoadmapOf(store, version.id)) return null;
    versions.push([version.refId, version.repo, version.updatedAt, version.state, archiveOf(store, version.id)?.at ?? null]);
  }
  return sha256(JSON.stringify(family.problem === null ? versions : ["isolated", versions]));
}
