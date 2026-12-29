import { closeFinding as close, findingAppliesToCandidate, type CloseFindingInput, type Finding } from "./findings.js";
import type { Store } from "./store.js";

export function closeFinding(store: Store, input: CloseFindingInput, now: Date) {
  return store.transact(() => {
    const result = close(store, input, now);
    if (result.ok) {
      for (const role of ["person", "lead"]) store.resolveEpisodes("finding-" + role + ":" + input.id, now);
    }
    return result;
  });
}

// A phone decision names the stamps on the build itself. Neither a base commit nor today's plan can replace one.
export function resultPins(store: Store, task: string, ref: number) {
  const builder = store.lastBuilderRun(ref);
  if (!builder?.headRevision || !builder.scopeDigest || builder.scopeDigest !== store.getScope(task)?.digest) return null;
  return { run: builder.id, head: builder.headRevision, digest: builder.scopeDigest };
}

export function findingCandidate(store: Store, one: Finding, taskId: string, currentBuilder: ReturnType<Store["lastBuilderRun"]>, currentScopeDigest: string | null) {
  const requiresCandidate = one.source === "build-review" || one.tier === "blocker";
  let runId: number | null = null;
  let head: string | null = null;
  let scopeDigest: string | null = null;
  if (requiresCandidate) {
    const currentValid = currentBuilder !== null && findingAppliesToCandidate(store, one, currentBuilder.id, taskId);
    const chosen = currentValid
      ? currentBuilder
      : (one.sourceRun === null ? null : store.getRun(one.sourceRun));
    if (chosen !== null) {
      const ownerTask = store.externalIdFor(chosen.taskRef);
      runId = chosen.id;
      head = chosen.headRevision ?? chosen.baseRevision ?? null;
      scopeDigest = chosen.scopeDigest ?? (ownerTask === taskId ? currentScopeDigest : ownerTask === null ? null : store.getScope(ownerTask)?.digest ?? null);
    }
  }
  return { runId, head, scopeDigest, requiresCandidate };
}
