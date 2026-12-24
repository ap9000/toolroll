import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { openStore } from "./store.js";
import { ensureGlobalBoard } from "./roadmap.js";
import { parsePageBlocks, readPageBlocks } from "./page-blocks.js";
import { MAX_PAGE_BYTES } from "./contracts/canvas-page.js";

const fixtures: { body: string; blocks: unknown[] }[] = JSON.parse(readFileSync("test/fixtures/page-blocks.json", "utf8"));
test.each(fixtures)("only documented blocks in Markdown prose resolve ($#)", ({ body, blocks }) => {
  expect(parsePageBlocks(body)).toEqual({ blocks, truncated: false });
});

const now = new Date("2026-12-24T10:00:00Z");
const repo = "/project", project = "a".repeat(64), slug = "work", digest = "b".repeat(64);
const tasks = "[[live:tasks limit=20]]", board = "[[roadmap:board=global view=list]]";
const request = { project, slug, digest, blocks: "0" };

test("invalid limits, oversize input and missing selections never query work", () => {
  const store = openStore(":memory:");
  const queries = vi.spyOn(store.handle, "prepare");
  try {
    for (const body of [tasks + "😀".repeat(MAX_PAGE_BYTES / 4), ...fixtures.filter(f => !f.blocks.length).map(f => f.body),
      "[[live:tasks limit=" + "9".repeat(200_000) + "]]"]) {
      expect(readPageBlocks(store, repo, body, request, now)).toBeNull();
    }
    expect(readPageBlocks(store, repo, tasks, { ...request, blocks: "0,1" }, now)).toBeNull();
    expect(queries).not.toHaveBeenCalled();
  } finally { queries.mockRestore(); store.close(); }
});

test("refresh uses indexed project seeks and bounds both rows and serialized bytes", () => {
  const store = openStore(":memory:"), db = store.handle;
  try {
    ensureGlobalBoard(store, now);
    db.exec(`WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<5000)
      INSERT INTO task(id,title,state,created_at,updated_at) SELECT 't'||n,'Task '||n,'queued','t','t' FROM ids;
      INSERT INTO task_ref(backend,external_id,repo)
        SELECT 'built-in',id,CASE WHEN rowid<=4000 THEN '/project' WHEN rowid=5000 THEN NULL ELSE '/foreign' END FROM task ORDER BY rowid;
      INSERT INTO task_ref(backend,external_id,repo) VALUES('other','t4999','/project');
      INSERT INTO roadmap_item(board_id,column_id,repo,title,position,created_via,content_provenance,actor_person,created_at,updated_at)
        SELECT 'global','inbox',repo,'Idea '||id,id,'console','person','reader','t','t' FROM task_ref WHERE backend='built-in' ORDER BY id;
      INSERT INTO roadmap_board(id,repo,name,created_at,updated_at) VALUES('proj:0123456789abcdef','/foreign','Private','t','t');`);
    const before = db.prepare("SELECT total_changes() AS n").get();
    const sql = vi.spyOn(db, "prepare");
    const body = [tasks, board, tasks, tasks, tasks, tasks, board].join("\n");
    const refresh = (blocks: string) => readPageBlocks(store, repo, body, { ...request, blocks }, now);
    const result = refresh("0,1,2,3,4,5")!;
    const statements = sql.mock.calls.map(([statement]) => statement);
    sql.mockRestore();
    expect(result.truncated).toBe(true);
    expect(result.blocks.map(block => block.rows.length)).toEqual([20, 20, 20, 0, 0, 0]);
    expect(result.blocks.every(block => block.truncated)).toBe(true);
    expect(result.blocks[0]?.rows[0]).toEqual({ id: "t4000", title: "Task 4000", status: "Queued" });
    expect(result.blocks[1]?.rows[0]).toEqual({ id: "rm-4000", title: "Idea 4000", status: "Inbox" });
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
    for (const index of ["task_ref_repo", "roadmap_item_board_repo"]) {
      const query = statements.find(s => s.includes(index))!;
      const plan = db.prepare("EXPLAIN QUERY PLAN " + query).all(...Array(query.match(/\?/g)!.length).fill(null))
        .map(row => row.detail).join("\n");
      expect(plan).toMatch(new RegExp("SEARCH .*" + index));
      expect(plan).not.toMatch(/SCAN (?:task|roadmap_item|run)\b|TEMP B-TREE/);
    }
    db.exec("UPDATE task SET state='done' WHERE id='t4000'; UPDATE roadmap_item SET title='Edited', column_id='done' WHERE id=4000");
    expect(refresh("0,1")?.blocks).toMatchObject([
      { rows: expect.arrayContaining([{ id: "t4000", title: "Task 4000", status: "Ready" }]) },
      { rows: expect.arrayContaining([{ id: "rm-4000", title: "Edited", status: "Done" }]) },
    ]);
    db.exec(`INSERT INTO hold(task_ref,owner_kind,owner_id,reason,held_at) VALUES(3999,'operator','reader','Pause','t');
      UPDATE task SET state='running' WHERE id='t3998';
      UPDATE task_ref SET plan='requested' WHERE external_id='t3998';
      INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,finished_at,outcome)
        VALUES(4000,'lease','r','branch','wt','t','t','built');
      INSERT INTO run_check(run,status) VALUES(1,'failed');`);
    const statuses = () => refresh("0")!.blocks[0]!.rows.slice(0, 3).map(r => r.status);
    expect(statuses()).toEqual(["Failed", "Stopped", "Planning"]);
    db.prepare(`INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source)
      VALUES('t','operator:reader',?,'t4000',1,'assignment handoff checked',?,'work')`).run(repo, digest);
    expect(statuses()[0]).toBe("Complete");
    const readBoard = (id: string) => readPageBlocks(store, repo, board.replace("global", id), request, now);
    const foreign = readBoard("proj:0123456789abcdef");
    expect(foreign?.blocks[0]).toMatchObject({ state: "unavailable", rows: [] });
    expect(foreign).toEqual(readBoard("proj:ffffffffffffffff"));
    db.prepare("UPDATE task SET title=? WHERE rowid BETWEEN 3900 AND 4000").run("\u0001".repeat(2000));
    const large = refresh("0,2,3")!;
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: large }))).toBeLessThanOrEqual(48 * 1024);
    expect(large.blocks.every(b => b.truncated)).toBe(true);
    expect(large.blocks.flatMap(b => b.rows).length).toBeLessThan(60);
  } finally { store.close(); }
});
