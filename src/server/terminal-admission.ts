import { SHELL_NO_COMMIT, SHELL_NO_RESULT, takeOverRevisionOf, takeOverRunsOf } from "../engine-reads.js";
import { rowVisible } from "../project.js";
import type { Run, TaskFamily } from "../store.js";
import type { ServerRuntime } from "./runtime.js";
import type { TerminalSummary } from "../live-terminal.js";

export function terminalAdmission(runtime: ServerRuntime) {
  const { store, codingProjectAllowed, liveCeiling } = runtime;
  const operatorAllowed = (name: string, generation: number) =>
    !store.isDemo() && runtime.codingActorAllowed({ name, generation });
  const ownedBy = (name: string, generation: number, localGeneration: number | null, terminal: TerminalSummary | null): terminal is TerminalSummary =>
    terminal !== null && terminal.owner === name && terminal.generation === generation && terminal.localGeneration === localGeneration;
  /** The project a terminal works in is one the coding workspace admits for this person, now. */
  const projectAllowed = (name: string, repo: string): boolean =>
    rowVisible(liveCeiling(), repo) && store.accountCanAccess(name, repo) && codingProjectAllowed(repo);
  /**
   * A take-over's build (T4): any builder/scout run of this task still in view, with the commit Toolroll recorded for
   * it (its saved head commit, or the base commit it started from if it failed or is still running), and the project
   * Toolroll records for its task. Read from the store only; the caller named only the task and the build.
   */
  const takeOverOf = (taskId: string, runId: number): { repo: string; revision: string; run: Run; family: TaskFamily } | string => {
    const family = runtime.familyOf(taskId);
    if (family === null || family.problem !== null) return "No such task.";
    const run = takeOverRunsOf(store, family).filter(one => runtime.runVisible(one)).find(one => one.id === runId) ?? null;
    if (run === null) return SHELL_NO_RESULT;
    const revision = takeOverRevisionOf(run);
    if (revision === null) return SHELL_NO_COMMIT;
    const repo = runtime.taskRepoOf(run.taskRef);
    if (repo === null) return "This build's project isn't known here.";
    return { repo, revision, run, family };
  };

  return { operatorAllowed, projectAllowed, ownedBy, takeOverOf };
}
