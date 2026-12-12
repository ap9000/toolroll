import type { CanvasReadDeps } from "../canvas-reads.js";
import type { Store } from "../store.js";
import { storedTaskStatus } from "../flow-card-task.js";
import { STATUS_OF_HEADLINE } from "../youiyoux-intake.js";

/** The index and the reader must agree on published pins, including filed options. */
export function canvasReads(store: Store, home?: () => string, now?: Date): CanvasReadDeps {
  return {
    ...(home ? {home} : {}),
    task(id,repo) {
      const family = store.taskFamilyOf(id,[repo],false);
      if (!family || family.problem || family.current.repo !== repo || family.root.repo !== repo) return null;
      const status = now ? storedTaskStatus(store,family.current.id,repo,now) : null;
      return { id:family.root.id, title:family.current.title, status:status ? STATUS_OF_HEADLINE[status.status.headline] : null };
    },
    filed(repo,request) {
      const row = store.handle.prepare("SELECT task_id,status,kind FROM youiyoux_request WHERE repo=? AND request=?").get(repo,request);
      return row ? {taskId:row["task_id"] === null ? null : String(row["task_id"]),
        status:row["status"] === null ? null : String(row["status"]), kind:String(row["kind"])} : null;
    },
  };
}
