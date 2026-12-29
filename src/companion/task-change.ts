import { resultSessionAllowed } from "../assignment.js";
import { isProtectedWork, protectedChanges } from "../approval-policy.js";
import { idOf, refuse, sha256 } from "../engine-service.js";
import { familyRootOf, findingAppliesToCandidate, getFinding } from "../findings.js";
import { resultPins } from "../task-recovery.js";
import type { Store } from "../store.js";
import { canonicalJson } from "./webauthn.js";

const fields = {
  "task.archive": ["stamp"],
  "task.scope": ["source", "goal", "paths", "exclusions", "requirements"],
  "finding.close": ["finding", "round", "run", "head", "digest", "note"],
};
type TaskChange = keyof typeof fields;
export function isTaskChange(action: unknown): action is TaskChange {
  return typeof action === "string" && Object.hasOwn(fields, action);
}

export function currentFinding(store: Store, taskId: string, params: Record<string, unknown>, account: string) {
  const finding = getFinding(store, idOf(params, "finding", "Name the finding."));
  if (!finding?.repo || (finding.sentBy !== account && !(finding.source === "build-review" && finding.sentBy === "automatic review")) ||
    finding.state !== "with-person" || finding.repo !== store.lookupRef(taskId)?.repo || finding.familyRoot !== familyRootOf(store, taskId))
    return refuse("not_found", "No such finding.");
  const family = store.taskFamilyOf(taskId, null, true);
  if (!family || family.problem)
    return refuse("stale_task", "This finding changed. Refresh the result.");
  if (finding.rounds !== params.round) {
    // A pre-build decision has no result to refresh. Keep its original refusal contract.
    if (family.current.state === "queued" && finding.source === "person" && finding.sourceRun === null && params.run === undefined)
      return refuse("refused", "This finding changed. Refresh the task.");
    return refuse("stale_task", "This finding changed. Refresh the result.");
  }
  // A family link can name the root before a build exists. Bind the challenge to the finding's exact owner too.
  if (family.current.id !== taskId) {
    const pending = family.root.id === taskId && family.current.id === finding.taskId && family.current.state === "queued" &&
      family.versions.every(v => v.repo === finding.repo) && finding.source === "person" && finding.tier !== "blocker" &&
      finding.sourceRun === null && finding.revision === null && params.run === undefined && params.head === undefined &&
      params.digest === undefined &&
      !store.handle.prepare("SELECT 1 FROM run WHERE task_ref = ? LIMIT 1").get(family.current.refId);
    if (!pending) return refuse("stale_task", "This finding changed. Refresh the result.");
  }
  if (family.current.state === "done" || params.run !== undefined) {
    const pins = resultPins(store, taskId, family.current.refId);
    if (!pins || pins.run !== params.run || pins.head !== params.head || pins.digest !== params.digest)
      return refuse("stale_task", "The result changed. Refresh before deciding.");
    if (!findingAppliesToCandidate(store, finding, pins.run, taskId))
      return refuse("stale_task", "This finding belongs to a different result.");
  }
  return { ...finding, repo: finding.repo, target: family.current.id };
}

// Rebuild the exact phone edit and the waiver's standing both at challenge time and inside the write.
// Only its digest is saved with the challenge. A phone cannot declare its own waiver routine.
export function taskChangeBinding(store: Store, root: string, action: TaskChange, taskId: string, params: Record<string, unknown>, account: string) {
  const values = Object.fromEntries(fields[action].map(key => [key, params[key]]));
  const sawDigest = sha256(canonicalJson({ task: taskId, ...values }));
  let target = taskId;
  let exception = false;
  if (action === "finding.close") {
    const finding = currentFinding(store, taskId, params, account);
    target = finding.target;
    const rules = store.approvalRules(finding.repo);
    exception = finding.tier === "blocker" || finding.invariantClass === "trust-boundary" ||
      (finding.file !== null && protectedChanges(rules, [finding.file]).length > 0) ||
      [taskId, finding.taskId, finding.familyRoot].some(id => isProtectedWork(rules, store.getScope(id)?.touches ?? []));
    if (finding.source === "build-review") {
      const run = idOf(params, "run", "Name the build.");
      exception ||= finding.invariantClass !== "functional" || !resultSessionAllowed(store, taskId, run, root);
    }
  }
  return { verb: "flow", action, taskId: target, sawDigest, exception } as const;
}
