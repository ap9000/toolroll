import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Store } from '../src/store.js';

/** Smaller CI runs keep the same mix of states, attempts and intentionally absent artifacts. */
export function seedWorkspaceHistory(store: Store, directory: string, now: Date, tasks = 10_000, projects = 100): string[] {
  const repos = Array.from({ length: projects }, (_, index) => {
    const repo = join(directory, `project-${index}`); mkdirSync(repo); return repo;
  });
  const task = store.handle.prepare('INSERT INTO task(id,title,state,created_at,updated_at) VALUES(?,?,?,?,?)');
  const ref = store.handle.prepare("INSERT INTO task_ref(backend,external_id,repo) VALUES('built-in',?,?)");
  const run = store.handle.prepare("INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,finished_at,outcome,handoff) VALUES(?,?,'synthetic','synthetic','/synthetic/unread',?,?,'failed',?)");
  const artifact = store.handle.prepare("INSERT INTO artifact(run,kind,key,bytes_original,bytes_stored,sha256,capture,created_at) VALUES(?,'handoff',?,4096,4096,?,'synthetic benchmark; files deliberately absent',?)");
  store.transact(() => {
    for (let p=0; p<projects; p++) store.handle.prepare('INSERT INTO project(path,name,added_at,last_opened_at) VALUES(?,?,?,?)').run(repos[p]!, `Synthetic project ${p}`, now.toISOString(), now.toISOString());
    for (let i=0; i<tasks; i++) {
      const id = `scale-${String(i).padStart(5,'0')}`;
      const time = new Date(now.getTime() - i * 1000).toISOString();
      task.run(id, `Synthetic task ${i}: preserve the saved result and its project context`, i%10===0 ? 'cancelled' : i%3===0 ? 'failed' : 'queued', time, time);
      const taskRef = ref.run(id, repos[i%projects]!).lastInsertRowid;
      for (let attempt=0; attempt<3; attempt++) {
        const runId = run.run(taskRef, `${id}-${attempt}`, time, time, `Synthetic historical output ${'x'.repeat(4000)}`).lastInsertRowid;
        for (let part=0; part<3; part++) artifact.run(runId, `synthetic/${runId}-${part}`, '0'.repeat(64), time);
      }
    }
  });
  return repos;
}
