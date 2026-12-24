import { readFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { greenBuild, greenWorld, NOW } from "../test/green-result-world.js";
import { liveBuild, LIVE_REPO } from "../test/live-steer-fixture.js";
import { assignmentOf } from "./assignment.js";
import { assignmentCardOf } from "./assignment-presentation.js";
import { taskWorkSummaryOf } from "./work-summary.js";
import { LAUNCH_HOLD_PREFIX } from "./launch-failures.js";
import { VERIFICATION_RECEIPT_CAPTURE } from "./verification-evidence.js";
import { STORAGE_HOLD_PREFIX } from "./needs-you.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, verifiedAuthor } from "./store.js";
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

test("live tasks agree with the task page through approval, holds, checks and revision completion", () => {
  const world = greenWorld("page-status-", LIVE_REPO);
  const { store, repo, root } = world;
  try {
    const access = { principal: "operator" as const, repos: [repo] };
    const original = greenBuild(world, "original");
    const by = store.getScope("original")!.approvedBy!;
    const brief = store.saveArtifact({ run: original, kind: "revision-brief", key: "brief.json", sha256: digest,
      bytesOriginal: 0, bytesStored: 0, truncated: false, capture: "synthetic revision" }, NOW);
    greenBuild(world, "revision");
    store.markRevision(store.lookupRef("revision")!.id, "original", brief);
    greenBuild(world, "completed");
    for (const id of ["completed", "revision"]) {
      const receipt = assignmentOf(store, id, NOW, access, root)!.receipt!;
      store.recordAction({ at: NOW.toISOString(), actor: "operator:" + by, repo, taskId: id === "revision" ? "original" : id,
        runId: receipt.runId, action: COMPLETION_ACTION, outcome: receipt.digest, source: "work" });
    }
    greenBuild(world, "failed-check", { exit: 1 });
    const refuted = greenBuild(world, "refuted");
    store.handle.prepare("DELETE FROM run_check WHERE run=?").run(refuted);
    store.handle.prepare("DELETE FROM artifact WHERE run=? AND capture=?").run(refuted, VERIFICATION_RECEIPT_CAPTURE);
    store.saveProofVerdict(refuted, "refuted", ["the repository's approved verification command exited 1"], NOW, [], "refuted");
    const create = (id: string) => {
      store.createTask({ id, title: id }, NOW);
      const ref = store.lookupRef(id)!.id;
      store.placeTask(ref, repo, {}, NOW);
      return ref;
    };
    create("unapproved");
    create("no-build");
    store.setTaskState("no-build", "done", NOW);
    for (const id of ["planned", "running", "held", "storage", "launch"]) {
      const taskRef = create(id);
      const scope = propose(store, { taskId: id, goal: id, now: NOW });
      if (id === "planned") store.handle.prepare("UPDATE task_ref SET plan='drafted' WHERE id=?").run(taskRef);
      expect(approve(store, id, by, NOW, scope.digest, world.password).ok).toBe(true);
      if (id === "held") store.hold(taskRef, "Pause", null, NOW);
      if (["held", "storage", "launch"].includes(id)) store.holdOwned({ taskRef, ownerKind: "backoff", ownerId: id + ":" + taskRef,
        reason: id === "storage" ? STORAGE_HOLD_PREFIX + "Unavailable" : id === "launch" ? LAUNCH_HOLD_PREFIX + "Cannot start" : "Retry", until: id === "held" ? NOW : null }, NOW);
    }
    const { runId } = liveBuild(store, NOW, { taskId: "running" });
    store.setTaskState("running", "running", NOW);
    const compare = () => {
      const rows = readPageBlocks(store, repo, tasks, request, NOW, root)!.blocks[0]!.rows;
      const expected = Object.fromEntries(["planned", "unapproved", "completed", "revision", "held", "storage", "launch",
        "no-build", "refuted", "failed-check", "running"].map(id => {
        const assignment = assignmentOf(store, id, NOW, access, root)!;
        const work = taskWorkSummaryOf(store, assignment.activeTaskId, NOW, access)!;
        return [id, assignmentCardOf(assignment, { workStatus: work.status }).status.headline];
      }));
      expect.soft(expected).toMatchObject({ planned: "Queued", completed: "Complete", revision: "Complete", "failed-check": "Failed",
        refuted: "Failed", held: "Stopped", launch: "Needs you", storage: "Needs you", "no-build": "Needs you", unapproved: "Needs you" });
      expect.soft(Object.fromEntries(rows.map(row => [row.id, row.status]))).toMatchObject(expected);
    };
    compare();
    const pause = store.requestPause({ taskId: "running", runId, by: verifiedAuthor(by), via: "web", requestId: "pause-build" }, NOW);
    if (!pause.ok) throw Error(pause.reason);
    store.markPauseSent(pause.pause, NOW);
    store.markRunPaused(runId, NOW);
    expect(store.pauseStateOf(runId)).toBe("paused");
    store.holdOwned({ taskRef: store.lookupRef("held")!.id, ownerKind: "backoff", ownerId: "later", reason: "Retry", until: null }, NOW);
    compare();
  } finally { world.close(); }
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
    const person = addApprover(store, "reader", now);
    if (!person.ok) throw Error(person.reason);
    for (const phase of ["plan", "build", "review"]) store.setPhaseConfig("installation", phase, "claude", "sonnet", "test", now);
    register(store, { name: "r", host: "test", repos: [repo], capacity: 2, now, newToken: () => "fixture-runner" });
    const scope = propose(store, { taskId: "t4000", goal: "Edit", now });
    expect(approve(store, "t4000", "reader", now, scope.digest, person.token).ok).toBe(true);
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
    const planFor = (part: string) => {
      const query = statements.find(q => q.includes(part))!;
      return db.prepare("EXPLAIN QUERY PLAN " + query).all(...Array(query.match(/\?/g)!.length).fill(null))
        .map(row => row.detail).join("\n");
    };
    for (const index of ["task_ref_repo", "roadmap_item_board_repo"]) {
      const plan = planFor(index);
      expect(plan).toMatch(new RegExp("SEARCH .*" + index));
      expect(plan).not.toMatch(/SCAN (?:task|roadmap_item|run)\b|TEMP B-TREE/);
    }
    expect(planFor("WITH RECURSIVE descendants")).toMatch(/SEARCH child USING INDEX work_family_parent .*revision_of=/);
    expect(planFor("JOIN build_review ")).toMatch(/SEARCH r USING .*task_ref=.*SEARCH b USING INTEGER PRIMARY KEY/s);
    expect(planFor("JOIN decision ")).toMatch(/SEARCH d USING .*work_open_decision/);
    expect(planFor("FROM notification")).toMatch(/SEARCH notification .*dedupe_key/);
    db.prepare(`INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,finished_at,outcome,head_revision,scope_digest)
      VALUES(4000,'lease','r','branch','wt',?,?,'built',?,?)`).run(now.toISOString(), now.toISOString(), "a".repeat(40), scope.digest);
    db.exec("UPDATE task SET state='done' WHERE id='t4000'; UPDATE roadmap_item SET title='Edited', column_id='done' WHERE id=4000");
    expect(refresh("0,1")?.blocks).toMatchObject([
      { rows: expect.arrayContaining([{ id: "t4000", title: "Task 4000", status: "Ready" }]) },
      { rows: expect.arrayContaining([{ id: "rm-4000", title: "Edited", status: "Done" }]) },
    ]);
    db.exec(`INSERT INTO hold(task_ref,owner_kind,owner_id,reason,held_at) VALUES(3999,'operator','reader','Pause','t');
      UPDATE task SET state='running' WHERE id='t3998';
      UPDATE task_ref SET plan='requested' WHERE external_id='t3998';
      INSERT INTO claim(lease_id,task_ref,runner,lease_generation,acquired_at,expires_at,heartbeat_at)
        VALUES('planning',3998,'r',1,'2026-12-24','2026-12-25','2026-12-24');
      INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,role)
        VALUES(3998,'planning','r','branch','wt','2026-12-24','planner');
      INSERT INTO run_check(run,status) VALUES(1,'failed');`);
    const statuses = () => refresh("0")!.blocks[0]!.rows.slice(0, 3).map(r => r.status);
    expect(statuses()).toEqual(["Failed", "Stopped", "Planning"]);
    const receipt = assignmentOf(store, "t4000", now, { principal: "operator", repos: [repo] })!.receipt!;
    db.prepare(`INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source)
      VALUES(?,'operator:reader',?,'t4000',1,'assignment handoff checked',?,'work')`).run(now.toISOString(), repo, receipt.digest);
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
