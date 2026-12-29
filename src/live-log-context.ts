// Apart from live-detail.ts, which the store itself is built on and so may import only its types.
import { enabledBy, savedCommands, stopSharedCommands } from "./live-detail.js";
import { captureRunLiveDetail, type Store } from "./store.js";

/** A run's trusted context for its live file: its own checkout, and its project's setting, captured for the run now —
 * before the file opens. The writer uses the captured answer: a capture that fails writes no commands. */
export function liveLogContext(store: Store, runId: number, taskRef: number, worktree: string | null, now: Date): { base: string | null; commands: boolean } {
  let repo: string | null = null;
  try { repo = store.refForId(taskRef)?.repo ?? null; } catch { repo = null; }
  try {
    const commands = store.transact(() => {
      stopSharedCommands(store, now);
      const project = repo ? savedCommands(store, repo) : false;
      const owner = project === null ? enabledBy(store) : null;
      return captureRunLiveDetail(store, runId, project === true || owner !== null, now, owner);
    });
    return { base: worktree, commands };
  } catch {
    return { base: worktree, commands: false };
  }
}
