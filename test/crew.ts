import { verifyApproverStanding } from "../src/principal.js";
import type { Store } from "../src/store.js";

export function crewThread(store: Store, repos: string[], now: Date) {
  const standing = verifyApproverStanding(store, "alex", store.accountOf("alex")!.generation, repos, "personal");
  if (!standing.ok) throw Error(standing.reason);
  return store.openLeadThread("alex", standing.who, now).thread.id;
}

export function crewSweep(store: Store, repo: string, tasks: string[], now: Date) {
  const thread = crewThread(store, [repo], now);
  const sweep = store.createSweep({ thread, owner: "alex", repo, title: "Search", brief: "Search and results", proposal: null, maxParallel: 2 }, now);
  tasks.forEach((task, i) => store.addSweepTask(sweep, task, i + 1, task));
  return { thread, sweep };
}
