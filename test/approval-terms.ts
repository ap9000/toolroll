/** The approval fingerprint for a task as it reads now (approval-summary.ts): what a scripted `task approve` names
 * with `--terms`, as a person would copy it from `task approve <id>`. Opens its own read of the database. */
import { openStore, type Store } from "../src/store.js";
import { storeEvidence } from "../src/evidence.js";
import { renderExecutionPlanDocument } from "../src/plan.js";
import { dirname, join } from "node:path";
import { planApprovalFor } from "../src/plan-approval.js";

export function termsArgs(databaseFile: string, taskId: string): string[] {
  const store = openStore(databaseFile);
  try { return ["--terms", planApprovalFor(store, join(dirname(databaseFile), "evidence"), taskId, new Date())?.digest ?? "none"]; } finally { store.close(); }
}

// Pin what a person sees independently of the card renderer.
export const computerAccess = "The agent can use this computer and the network. It can’t access Toolroll’s own data.";
export const accessLine = process.platform === "win32" ? "Network: the agent's provider" : `Access: ${computerAccess}`;
export const usualSettingsLine = process.platform === "win32"
  ? "Your usual project settings: checks Default · writes only its checkout, its caches and its temp folder · reads your home folder, as in Anthropic's sandbox runtime; never Toolroll's own folders; other tasks' work read, never written · time limit stops after 1000 turns or 20 min without progress · fixes on the same model, up to 4 turns and 5 min · effort medium · fixes: low · project checks sandboxed"
  : "Your usual project settings: checks Default · time limit stops after 1000 turns or 20 min without progress · fixes on the same model, up to 4 turns and 5 min · effort medium · fixes: low";

// The sizer's model name appears only in the summary, outside the task's own words.
export function privateSummary(store: Store, taskId: string, now: Date): void {
  const result = store.applySizing(taskId, { size: "medium", risky: false, source: "classifier", reason: "one change", by: "Local model ~/.ssh" }, { followPlanning: false }, now);
  if (!result.ok) throw new Error(result.reason);
}

export function stagePlanEdit(store: Store, root: string, task: string, now: Date) {
  const taskRef = store.lookupRef(task)!.id;
  const route = store.routeAuthorityFor(taskRef, "planner");
  if (!route?.ok) throw Error("No planner route");
  const run = store.startRun({ taskRef, role: "planner", runner: "fixture", leaseId: "plan-" + task, branch: "work", worktree: root, route: route.stamp, now });
  const save = (name: string, step: string) => storeEvidence(store, root, run, "plan", name, Buffer.from(renderExecutionPlanDocument({
    approach: "Keep the signed terms.", milestones: [step], dependencies: ["None"], risks: ["None"], proof: ["Run tests"],
  })), "planner", now);
  // An applied edit can differ from the newest planner artifact. Keep the latter unchanged through the press.
  const artifact = save("edit.md", "Check the results twice");
  const original = save("plan.md", "Check the results");
  store.finishRun(run, { outcome: "built", now });
  const shared = { taskRef, author: "alex", originRun: run, reason: "Update checks", evidenceLink: null, authorityKind: "plan-only" as const,
    authorityDigest: store.getScope(task)!.digest, changedFields: [], status: "applied" as const };
  store.insertPlanRevision({ ...shared, revision: 1, artifact: original, parentHash: null, kind: "initial" }, now);
  return () => store.insertPlanRevision({ ...shared, revision: 2, artifact, parentHash: store.getArtifact(original)!.sha256, kind: "operator-edit" }, now);
}
