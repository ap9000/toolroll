/** A question an agent parks on (a build, a plan, a scout): its contract, and the options Toolroll itself acts on. */
import { parseDecision, type ParsedDecision, type ParseResult, type Problem } from "./decision.js";
import type { Answer } from "./structured-json.js";
import { withInstallOptions } from "./missing-tools.js";
import { waitForParentId, waitUntilLandedProblem, waitUntilLandedReason, type Store } from "./store.js";

/** parseDecision, with each `install-<tool>` option in Toolroll's own words and each `wait-for-<task>` one it can keep. */
export function parseAsked(store: Store, taskId: string, said: string | Answer): ParseResult {
  const read = parseDecision(said);
  if (!read.ok) return read;
  const problems = waitOptionProblems(store, taskId, read.decision);
  return problems.length > 0 ? { ok: false, problems } : withInstallOptions(read.decision);
}

/** What a build is told about work that should land first (planning has its own words for it). */
export const WAIT_FOR_TASK_RULE: readonly string[] = [
  "If the work should wait until another task lands, ask, and give that option",
  "the id `wait-for-<task-id>`: the task's id is its branch name after",
  "`toolroll/`. This task then starts again by itself on the updated main.",
];

/** Reject `wait-for-<id>` decision options that cannot record a valid until_landed edge (unknown task, own family, or cycle). */
function waitOptionProblems(store: Store, taskId: string, decision: ParsedDecision): Problem[] {
  const problems: Problem[] = [];
  for (let i = 0; i < decision.options.length; i += 1) {
    const option = decision.options[i]!;
    const parentId = waitForParentId(option.id);
    if (parentId === null) continue;
    const issue = waitUntilLandedProblem(store, taskId, parentId);
    if (issue === null) continue;
    const reason =
      issue === "unknown-task"
        ? "unknown-wait-parent"
        : issue === "self-family"
          ? "self-wait-parent"
          : "cycle-wait-parent";
    problems.push({
      reason,
      message: waitUntilLandedReason(issue, parentId, `options[${i}].id ("${option.id}")`),
    });
  }
  return problems;
}
