import { resultSessionAllowed } from "../assignment.js";
import { isProtectedWork, protectedChanges } from "../approval-policy.js";
import { idOf, refuse, sha256 } from "../engine-service.js";
import { familyRootOf, getFinding } from "../findings.js";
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

// Rebuild the exact phone edit and the waiver's standing both at challenge time and inside the write.
// Only its digest is saved with the challenge. A phone cannot declare its own waiver routine.
export function taskChangeBinding(store: Store, root: string, action: TaskChange, taskId: string, params: Record<string, unknown>) {
  const values = Object.fromEntries(fields[action].map(key => [key, params[key]]));
  const sawDigest = sha256(canonicalJson({ task: taskId, ...values }));
  let exception = false;
  if (action === "finding.close") {
    const finding = getFinding(store, idOf(params, "finding", "Name the finding."));
    if (!finding?.repo || finding.repo !== store.lookupRef(taskId)?.repo || finding.familyRoot !== familyRootOf(store, taskId))
      return refuse("not_found", "No such finding.");
    const rules = store.approvalRules(finding.repo);
    exception = finding.tier === "blocker" || finding.invariantClass === "trust-boundary" ||
      (finding.file !== null && protectedChanges(rules, [finding.file]).length > 0) ||
      [taskId, finding.taskId, finding.familyRoot].some(id => isProtectedWork(rules, store.getScope(id)?.touches ?? []));
    if (finding.source === "build-review") {
      const run = idOf(params, "run", "Name the build.");
      exception ||= finding.invariantClass !== "functional" || !resultSessionAllowed(store, taskId, run, root);
    }
  }
  return { verb: "flow", action, taskId, sawDigest, exception } as const;
}
