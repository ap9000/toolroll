import type { Store } from "./store.js";

// Never ask the project snapshot reader for an implicit or unbounded scope.
export function leadSnapshot(store: Store, repos: readonly string[], now: Date): import("./store.js").ChatSnapshot {
  return repos.length ? store.chatSnapshot(repos, now) : {
    repos: [], tasks: [], decisions: [], incidents: [], publications: [],
    tasksSaturated: false, decisionsSaturated: false, incidentsSaturated: false, publicationsSaturated: false,
  };
}
