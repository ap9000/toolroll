import type { Store } from "../src/store.js";

export const histories = [
  { runs: 19, versions: 9, reviews: 9 },
  { runs: 30, versions: 7, reviews: 7 },
  { runs: 86, versions: 3, reviews: 0 },
] as const;
export type History = typeof histories[number];

export function priorAttempts(store: Store, shape: History, task: string, repo: string, ref: number, start: Date) {
  const db = store.handle;
  const count = shape.runs - shape.versions - shape.reviews;
  for (let i = 0; i < count; i++) {
    const at = new Date(+start - (count - i) * 60_000).toISOString();
    const run = Number(db.prepare(`INSERT INTO run(task_ref,lease_id,runner,role,branch,worktree,outcome,reason,started_at,finished_at)
      VALUES(?,?,'worker-1',?,'toolroll/retry','/build-box/retry','failed',?,?,?)`).run(ref, task + "-" + i, i % 3 === 0 ? "builder" : "planner", i === 0 ? "interrupted" : "check", at, at).lastInsertRowid);
    if (i === 0) store.recordAction({ actor: "system", repo, taskId: task, runId: run, at, action: "run handed back for switch", outcome: "requeued", source: "work", detail: "Worker update" });
    else db.prepare("INSERT INTO run_check(run,status,exit_code) VALUES(?,'failed',1)").run(run);
  }
}

export function reviewedBuild(store: Store, root: string, task: string, repo: string, ref: number, run: number,
  head: string, scope: string, next: string | undefined, at: string) {
  const db = store.handle;
  const reviewer = Number(db.prepare(`INSERT INTO run(task_ref,lease_id,runner,role,parent_run,outcome,started_at,finished_at)
    VALUES(?,?,'worker-1','reviewer',?,'no-change',?,?)`).run(ref, "review:" + run, run, at, at).lastInsertRowid);
  db.prepare(`INSERT INTO build_review(run,task_id,repo,state,reviewer_run,findings_json,sent_back_as,queued_at,finished_at)
    VALUES(?,?,?,'reviewed',?,'{"findings":[]}',?,?,?)`).run(run, task, repo, reviewer, next ?? null, at, at);
  db.prepare(`INSERT INTO review_pass(source_run,task_id,repo,reviewer_run,state,reviewed_head,scope_digest,sent_back_as,queued_at,finished_at)
    VALUES(?,?,?,?,'reviewed',?,?,?,?,?)`).run(run, task, repo, reviewer, head, scope, next ?? null, at, at);
  if (next) {
    db.prepare(`INSERT INTO repair_chain(root_task,source_run,attempt,draft_task,basis,unresolved_json,outcome,created_at,settled_at)
      VALUES(?,?,(SELECT count(*)+1 FROM repair_chain WHERE root_task=?),?,'human','["c1"]','resolved',?,?)`).run(root, run, root, next, at, at);
    return;
  }
  const receipt = db.prepare(`INSERT INTO review_check_receipt(reviewer_run,source_run,head,command_id,approval_digest,status,exit_code,at)
    VALUES(?,?,?,'quick',?,'passed',0,?)`).run(reviewer, run, head, scope, at).lastInsertRowid;
  const finding = db.prepare(`INSERT INTO finding(family_root,task_id,repo,source,source_run,severity,tier,invariant_class,summary,action,sent_by,sent_at,
    state,verified_sha,verified_by_run,closed_by,closed_note,closed_at)
    VALUES(?,?,?,'build-review',?,'HIGH','blocker','functional','JPY rounding','Round once','automatic review',?,
    'closed',?,?,'automatic review','verified',?)`).run(root, task, repo, run, at, head, reviewer, at).lastInsertRowid;
  db.prepare(`INSERT INTO finding_event(finding_id,actor_kind,run_id,kind,sha,receipt_id,verdict,at)
    VALUES(?,'reviewer',?,'closed',?,?,?,?)`).run(finding, reviewer, head, receipt, scope, at);
}
