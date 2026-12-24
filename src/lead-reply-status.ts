import { storedTaskStatus } from "./flow-card-task.js";
import type { LeadProposal, Store } from "./store.js";

/** Resolve once per read, including tasks outside the visible Work window. */
export function replyTaskStatus(store: Store, repos: readonly string[], now: Date, root?: string) {
  const cache = new Map<string, string | undefined>();
  return (id: string) => {
    if (!cache.has(id)) {
      const ref = store.lookupRef(id);
      const headline = ref?.repo && repos.includes(ref.repo)
        ? storedTaskStatus(store, ref.externalId, ref.repo, now, root)?.status.headline : undefined;
      cache.set(id, headline === "Complete" ? "Done" : headline);
    }
    return cache.get(id);
  };
}

export function taskHeadlines(proposals: LeadProposal[], read: ReturnType<typeof replyTaskStatus>) {
  for (const proposal of proposals) {
    const id = proposal.outcome?.["taskId"] ?? proposal.payload["task"];
    if (typeof id !== "string") continue;
    const headline = read(id);
    if (headline) proposal.taskHeadline = headline;
  }
}

/** Indexed changes to the tasks linked from this thread, shared by web and phone watchers. */
export const REPLY_TASK_FINGERPRINT = `(SELECT group_concat(json_array(t.state, t.updated_at, s.approved_at,
      (SELECT MAX(id) FROM task_act WHERE task_ref=r.id),
      (SELECT MAX(id) FROM hold WHERE task_ref=r.id),
      (SELECT json_array(b.id,b.outcome,c.status,c.final,
          (SELECT MAX(id) FROM decision WHERE run=b.id AND state IN ('open','expired'))) FROM run b LEFT JOIN run_check c ON c.run=b.id
        WHERE b.task_ref=r.id ORDER BY b.id DESC LIMIT 1)))
    FROM lead_proposal p JOIN task t ON t.id=COALESCE(json_extract(p.outcome_json,'$.taskId'),json_extract(p.payload_json,'$.task'))
    JOIN task_ref r ON r.backend='built-in' AND r.external_id=t.id LEFT JOIN task_scope s ON s.task_id=t.id
    WHERE p.thread=?1)`;
