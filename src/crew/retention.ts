import { finishedTask } from "../finished-task-sql.js";
import { forgetCrewPick } from "./pick.js";
import type { Store } from "../store.js";

const cursor = "retention:crew";
type Entry = { id:number; bytes:number; board?:number };
export type CrewCleanup = { boards:number[]; next:number };

// The last task may finish while the workflow still waits for a decision. Sweep items outside the crew also count.
export const finishedCrew = `SELECT 1 FROM crew_board b WHERE b.id=?
  AND (b.card IS NULL OR EXISTS (SELECT 1 FROM flow_card c WHERE c.id=b.card AND c.state IN ('done','cancelled')))
  AND NOT EXISTS (SELECT 1 FROM crew_member m LEFT JOIN task_ref r ON r.id=m.task_ref
    WHERE m.board_id=b.id AND (r.id IS NULL OR NOT (${finishedTask("r")})))
  AND (b.card IS NOT NULL OR NOT EXISTS (SELECT 1 FROM lead_sweep_task st
    LEFT JOIN task_ref r ON r.backend='built-in' AND r.external_id=st.root_task
    WHERE st.sweep=CAST(substr(b.job,7) AS INTEGER) AND (r.id IS NULL OR NOT (${finishedTask("r")}))))`;

const closed = finishedCrew + " AND b.created_at<?";

export function planCrewCleanup(store:Store, before:string, chat:Entry[], limit:number) {
  const db=store.handle, after=store.serviceCursor(cursor);
  const page=db.prepare("SELECT id FROM crew_board WHERE id>? ORDER BY id LIMIT ?").all(after,limit+1);
  const finished=db.prepare(closed);
  const due=db.prepare(`SELECT id,length(body)+length(files_json)+64 AS bytes FROM crew_post
    WHERE board_id=? AND created_at<? ORDER BY created_at,id LIMIT ?`);
  const cleanup:CrewCleanup={boards:[],next:after};
  for (const row of page.slice(0,limit)) {
    const board=Number(row.id);
    if (finished.get(board,before)) {
      cleanup.boards.push(board);
      const rows=due.all(board,before,limit-chat.length+1);
      for (const post of rows) {
        if (chat.length===limit) return {cleanup,more:true};
        chat.push({id:Number(post.id),bytes:Number(post.bytes),board});
      }
    }
    cleanup.next=board;
  }
  if (page.length<=limit) cleanup.next=0;
  return {cleanup,more:page.length>limit};
}

export function crewPruner(store:Store, before:string, batch:number) {
  const db=store.handle, finished=db.prepare(closed);
  const overlaps=db.prepare(`DELETE FROM crew_overlap WHERE rowid IN
    (SELECT rowid FROM crew_overlap WHERE post=? OR other=? LIMIT ?)`);
  const remove=db.prepare(`DELETE FROM crew_post WHERE board_id=? AND id=? AND created_at<?
    AND NOT EXISTS (SELECT 1 FROM crew_overlap WHERE post=? OR other=?)`);
  const empty=db.prepare("SELECT 1 FROM crew_post WHERE board_id=? LIMIT 1");
  const spend=db.prepare("DELETE FROM crew_spend WHERE rowid IN (SELECT rowid FROM crew_spend WHERE board_id=? LIMIT ?)");
  const forget=db.prepare("DELETE FROM crew_board WHERE id=? AND NOT EXISTS (SELECT 1 FROM crew_spend WHERE board_id=?)");
  const repoOf=db.prepare("SELECT repo FROM crew_board WHERE id=?");
  return {
    post(board:number,id:number) {
      if (!finished.get(board,before)) return false;
      overlaps.run(id,id,batch);
      return !!remove.run(board,id,before,id,id).changes;
    },
    finish(cleanup:CrewCleanup,now:Date) {
      for (const board of cleanup.boards) store.transact(()=>{
        if (!finished.get(board,before) || empty.get(board)) return;
        spend.run(board,batch);
        const repo=repoOf.get(board)?.repo;
        if (forget.run(board,board).changes && typeof repo==="string") forgetCrewPick(store,repo,board);
      });
      store.setServiceCursor(cursor,cleanup.next,now);
    },
  };
}
