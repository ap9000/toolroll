import { join } from "node:path";
import { readFileSync, unlinkSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { greenBuild, greenWorld, NOW } from "../test/green-result-world.js";
import { liveBuild, LIVE_REPO } from "../test/live-steer-fixture.js";
import { assignmentOf } from "./assignment.js";
import { assignmentCardOf } from "./assignment-presentation.js";
import { taskWorkSummaryOf } from "./work-summary.js";
import { LAUNCH_HOLD_PREFIX } from "./launch-failures.js";
import { storeEvidence, verifiedBytesForTests } from "./evidence.js";
import { attachReadExecutor, ReadExecutor } from "./read-executor.js";
import { leadClaim } from "./lead-voice.js";
import { workIndexHeadlines, workIndexPage } from "./work-index.js";
import { sealVerificationReceipt, VERIFICATION_RECEIPT_CAPTURE } from "./verification-evidence.js";
import { STORAGE_HOLD_PREFIX } from "./needs-you.js";
import { COMPLETION_ACTION } from "./result-completion.js";
import { register } from "./runner.js";
import { addApprover, approve, propose } from "./scope.js";
import { openStore, verifiedAuthor } from "./store.js";
import { ensureGlobalBoard } from "./roadmap.js";
import { parsePageBlocks, readPageBlocks } from "./page-blocks.js";
import { pageCitations } from "./contracts/page-citations.js";
import { checkedBlocks } from "./contracts/page-blocks.js";
import { MAX_PAGE_BYTES } from "./contracts/canvas-page.js";

const fixtures: { body: string; blocks: unknown[]; labels?: string[] }[] = JSON.parse(readFileSync("test/fixtures/page-blocks.json", "utf8"));
test.each(fixtures)("only documented blocks in Markdown prose resolve ($#)", ({ body, blocks, labels = [] }) => {
  expect(pageCitations(body).map(c => c.label)).toEqual(labels);
  expect(parsePageBlocks(body)).toEqual({ blocks, truncated: false });
});

const now = new Date("2026-12-24T10:00:00Z");
const repo = "/project", project = "a".repeat(64), slug = "work", digest = "b".repeat(64);
const tasks = "[[live:tasks limit=20]]", board = "[[roadmap:board=global view=list]]";
const request = { project, slug, digest, blocks: "0" };

test("invalid limits, oversize input and missing selections never query work", async () => {
  const store = openStore(":memory:");
  const queries = vi.spyOn(store.handle, "prepare");
  try {
    for (const body of [tasks + "😀".repeat(MAX_PAGE_BYTES / 4), ...fixtures.filter(f => !f.blocks.length).map(f => f.body),
      "[[live:tasks limit=" + "9".repeat(200_000) + "]]"]) {
      expect(await readPageBlocks(store, repo, body, request, now)).toBeNull();
    }
    expect(await readPageBlocks(store, repo, tasks, { ...request, blocks: "0,1" }, now)).toBeNull();
    expect(queries).not.toHaveBeenCalled();
  } finally { queries.mockRestore(); store.close(); }
});

test("live tasks agree with the task page through approval, holds, checks and revision completion", async () => {
  const world = greenWorld("page-status-", LIVE_REPO);
  const { store, repo, root } = world;
  const reader = new ReadExecutor(world.db, 1);
  const detach = attachReadExecutor(store, reader);
  try {
    const original = greenBuild(world, "original");
    const by = store.getScope("original")!.approvedBy!;
    const access = { principal: "operator" as const, repos: [repo], viewer: by };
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
    create("claimed");
    expect(leadClaim(store, { account: by, lead: true }, "claimed", NOW).ok).toBe(true);
    const damaged = greenBuild(world, "damaged");
    greenBuild(world, "revoked");
    const taskWord = (id: string) => {
      const assignment = assignmentOf(store, id, NOW, access, root)!;
      const work = taskWorkSummaryOf(store, assignment.activeTaskId, NOW, access)!;
      return assignmentCardOf(assignment, { workStatus: work.status }).status.headline;
    };
    const liveWords = async () => {
      const rows = (await readPageBlocks(store, repo, tasks, request, NOW, root, by))!.blocks[0]!.rows;
      const live = Object.fromEntries(rows.map(row => [row.id, row.status]));
      const listed = workIndexPage(store, NOW, access, { project: repo, root }).items;
      expect.soft(live).toMatchObject(Object.fromEntries(listed.map(item => [item.activeTaskId, item.status.label])));
      return live;
    };
    const compare = async (damagedWord: string) => {
      const expected = Object.fromEntries(["planned", "unapproved", "completed", "revision", "held", "storage", "launch",
        "no-build", "refuted", "failed-check", "running", "claimed", "damaged", "revoked"].map(id => [id, taskWord(id)]));
      expect.soft(expected).toMatchObject({ damaged: damagedWord, revoked: "Ready",
        claimed: "Waiting", planned: "Queued", completed: "Complete", revision: "Complete", "failed-check": "Failed",
        refuted: "Failed", held: "Stopped", launch: "Needs you", storage: "Needs you", "no-build": "Needs you", unapproved: "Needs you" });
      expect.soft(await liveWords()).toMatchObject(expected);
    };
    await compare("Ready");
    // Damage the file without changing the database version or the request clock.
    unlinkSync(join(root, store.artifactsFor(damaged).find(a => a.capture === VERIFICATION_RECEIPT_CAPTURE)!.key));
    await compare("Needs you");
    const pause = store.requestPause({ taskId: "running", runId, by: verifiedAuthor(by), via: "web", requestId: "pause-build" }, NOW);
    if (!pause.ok) throw Error(pause.reason);
    store.markPauseSent(pause.pause, NOW);
    store.markRunPaused(runId, NOW);
    expect(store.pauseStateOf(runId)).toBe("paused");
    store.holdOwned({ taskRef: store.lookupRef("held")!.id, ownerKind: "backoff", ownerId: "later", reason: "Retry", until: null }, NOW);
    await compare("Needs you");
    expect(store.clearVerifyCommand(repo, by, NOW)).toBe(true);
    const revoked = await liveWords();
    expect(taskWord("revoked")).toBe("Needs you");
    expect(revoked.revoked).toBe(taskWord("revoked"));
    // Revocation at the exact instant of a recorded completion invalidates
    // the page's historical receipt. Work keeps the recorded completion.
    expect(taskWord("completed")).toBe("Needs you");
    expect(revoked).toMatchObject({ completed: "Complete", revision: "Complete" });
    const other = await readPageBlocks(store, repo, tasks, request, NOW, root, "other");
    expect(other?.blocks[0]?.rows.find(row => row.id === "claimed")?.status).toBe("Needs you");
    const pending = readPageBlocks(store, repo, tasks, request, NOW, root, by);
    store.handle.prepare("UPDATE task_ref SET repo=? WHERE external_id='claimed'").run("/elsewhere");
    expect((await pending)?.blocks[0]).toMatchObject({ state: "unavailable", rows: [] });
  } finally { detach(); await reader.close(); world.close(); }
});

test("a full Tasks block keeps evidence and transactions off the console", async () => {
  const world = greenWorld("page-reads-");
  const { store, repo, root } = world, db = store.handle;
  const reader = new ReadExecutor(world.db, 1);
  const detach = attachReadExecutor(store, reader);
  try {
    const content = Buffer.alloc(64 * 1024, 97);
    for (let i = 0; i < 20; i++) {
      const id = "build-" + i, first = greenBuild(world, id);
      const run = store.getRun(first)!;
      for (let j = 0; j < 3; j++) {
        const build = j === 0 ? first : store.startRun({ taskRef: run.taskRef, leaseId: id + "-" + j, runner: "r",
          branch: run.branch!, worktree: run.worktree!, route: store.runRoute(first)!, now: NOW });
        if (j > 0) {
          store.stampRun(build, { scopeDigest: run.scopeDigest!, baseRevision: run.baseRevision! });
          store.recordOutcomeFacts(build, { headRevision: run.headRevision! });
          store.finishRun(build, { outcome: "built", committed: true, now: NOW });
          storeEvidence(store, root, build, "check-log", "checks.txt", Buffer.from("passed"), "true", NOW, { captureStatus: "ok" });
          sealVerificationReceipt(store, root, build, run.headRevision!, store.liveVerifyCommand(repo)!, { configured: true, ran: true, exitCode: 0 }, NOW);
          store.recordRunCheck(build, { status: "passed", exitCode: 0, suites: [] }, NOW);
        }
        for (let k = 0; k < 12; k++) storeEvidence(store, root, build, "screenshot", k + ".png", content, "synthetic", NOW);
      }
    }
    const before = verifiedBytesForTests();
    const prepare = db.prepare.bind(db);
    const executed: string[] = [];
    let locked = 0;
    const sql = vi.spyOn(db, "prepare").mockImplementation(query => {
      const statement = prepare(query);
      const count = () => {
        if ((db as { isTransaction?: boolean }).isTransaction) locked++;
        executed.push(query);
      };
      return {
        get(...params) { count(); return statement.get(...params); },
        all(...params) { count(); return statement.all(...params); },
        run(...params) { count(); return statement.run(...params); },
      };
    });
    const start = performance.now();
    const delay = new Promise<number>(resolve => setImmediate(() => resolve(performance.now() - start)));
    const pending = readPageBlocks(store, repo, tasks, request, NOW, root);
    expect((db as { isTransaction?: boolean }).isTransaction).toBe(false);
    const result = await pending;
    const elapsed = await delay;
    const { opened, hashed } = verifiedBytesForTests();
    const statements = executed.splice(0);
    // Inspect the same projection the worker runs, on the instrumented fixture connection.
    const rows = result!.blocks[0]!.rows;
    const labels = workIndexHeadlines(store, NOW, rows.map(row => row.id), repo, null, root);
    const projected = executed;
    sql.mockRestore();
    expect(rows.map(r => r.status)).toEqual(rows.map(r => labels.get(r.id)));
    expect(verifiedBytesForTests().opened - opened).toBeLessThanOrEqual(3 * rows.length);
    const planFor = (part: string) => prepare("EXPLAIN QUERY PLAN " + projected.find(q => q.includes(part))!).all()
      .map(row => row.detail).join("\n");
    const details = [...new Set(projected)].flatMap(query => prepare("EXPLAIN QUERY PLAN " + query).all().map(r => r.detail));
    expect(details.join("\n")).not.toMatch(/SCAN (?:run|build_review|task_ref|artifact|notification)\b/);
    expect(projected.length).toBeLessThanOrEqual(80);
    expect(planFor("CROSS JOIN build_review")).toMatch(/SEARCH r USING .*task_ref=.*SEARCH b USING INTEGER PRIMARY KEY/s);
    expect(planFor("FROM artifact WHERE run IN")).toMatch(/SEARCH artifact USING .*work_artifact_run/);
    console.log(`Live Tasks next turn: ${elapsed.toFixed(2)} ms, ${statements.length} console statements, ${projected.length} for the Work projection`);
    expect(rows).toHaveLength(20);
    expect.soft(opened - before.opened).toBe(0);
    expect.soft(hashed - before.hashed).toBe(0);
    expect.soft(locked).toBe(0);
    expect((db as { isTransaction?: boolean }).isTransaction).toBe(false);
    expect.soft(statements.length).toBeLessThanOrEqual(4);
    const query = statements.find(one => one.includes("task_ref_repo"))!;
    const plan = prepare("EXPLAIN QUERY PLAN " + query).all(repo).map(row => row.detail).join("\n");
    expect(plan).toMatch(/SEARCH .*task_ref_repo/);
    expect(plan).not.toMatch(/SCAN (?:task|run|artifact)\b/);
  } finally { detach(); await reader.close(); world.close(); }
});

test("refresh uses indexed project seeks and bounds both rows and serialized bytes", async () => {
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
    const result = (await refresh("0,1,2,3,4,5"))!;
    const statements = sql.mock.calls.map(([statement]) => statement);
    sql.mockRestore();
    const expected = { ...request, blocks: result.requested };
    const parsed = parsePageBlocks(body).blocks;
    expect(checkedBlocks(result, expected, parsed)).toEqual(result);
    for (const changed of [{ project: digest }, { digest: project }, { slug: "other" }, { requested: "0" },
      { readAt: "invalid" }, { readAt: "5" }, { blocks: result.blocks.slice(1) }, ...[{ index: 1 }, { line: 1 }, { source: "roadmap" },
        { rows: [{ title: "Missing identity" }] }].map(fields => ({ blocks: [{ ...result.blocks[0], ...fields }, ...result.blocks.slice(1)] }))]) {
      expect(() => checkedBlocks({ ...result, ...changed }, expected, parsed)).toThrow();
    }
    expect(result.truncated).toBe(true);
    expect(result.blocks.map(block => block.rows.length)).toEqual([20, 20, 20, 0, 0, 0]);
    expect(result.blocks.every(block => block.truncated)).toBe(true);
    expect(result.blocks[0]?.rows[0]).toEqual({ id: "t4000", title: "Task 4000", status: "Queued" });
    expect(result.blocks[1]?.rows[0]).toEqual({ id: "rm-4000", title: "Idea 4000", status: "Inbox" });
    expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
    const planFor = (part: string) => {
      const query = statements.find(q => q.includes(part))!;
      return db.prepare("EXPLAIN QUERY PLAN " + query).all()
        .map(row => row.detail).join("\n");
    };
    for (const index of ["task_ref_repo", "roadmap_item_board_repo"]) {
      const plan = planFor(index);
      expect(plan).toMatch(new RegExp("SEARCH .*" + index));
      expect(plan).not.toMatch(/SCAN (?:task|roadmap_item|run)\b|TEMP B-TREE/);
    }
    expect(planFor("WITH RECURSIVE descendants")).toMatch(/SEARCH child USING INDEX work_family_parent .*revision_of=/);
    const work = planFor("WITH RECURSIVE admitted");
    expect(work).toMatch(/SEARCH r USING INTEGER PRIMARY KEY/);
    expect(work).toMatch(/SEARCH d USING .*work_open_decision/);
    expect(work).toMatch(/SEARCH br USING INTEGER PRIMARY KEY/);
    expect(work).not.toMatch(/SCAN (?:task_ref|task|run|build_review|notification)\b/);
    db.prepare(`INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,finished_at,outcome,head_revision,scope_digest)
      VALUES(4000,'lease','r','branch','wt',?,?,'built',?,?)`).run(now.toISOString(), now.toISOString(), "a".repeat(40), scope.digest);
    db.exec("UPDATE task SET state='done' WHERE id='t4000'; UPDATE roadmap_item SET title='Edited', column_id='done' WHERE id=4000");
    expect((await refresh("0,1"))?.blocks).toMatchObject([
      { rows: expect.arrayContaining([{ id: "t4000", title: "Task 4000", status: "Ready" }]) },
      { rows: expect.arrayContaining([{ id: "rm-4000", title: "Edited", status: "Done" }]) },
    ]);
    // Outside the demo, a missing reader cannot vouch for a Ready result.
    expect((await readPageBlocks(store, repo, body, { ...request, blocks: "0,1" }, now, "/evidence"))?.blocks)
      .toMatchObject([{ state: "unavailable", rows: [] }, { state: "ok", source: "roadmap" }]);
    db.exec(`INSERT INTO hold(task_ref,owner_kind,owner_id,reason,held_at) VALUES(3999,'operator','reader','Pause','t');
      UPDATE task SET state='running' WHERE id='t3998';
      UPDATE task_ref SET plan='requested' WHERE external_id='t3998';
      INSERT INTO claim(lease_id,task_ref,runner,lease_generation,acquired_at,expires_at,heartbeat_at)
        VALUES('planning',3998,'r',1,'2026-12-24','2026-12-25','2026-12-24');
      INSERT INTO run(task_ref,lease_id,runner,branch,worktree,started_at,role)
        VALUES(3998,'planning','r','branch','wt','2026-12-24','planner');
      INSERT INTO run_check(run,status) VALUES(1,'failed');`);
    const statuses = async () => (await refresh("0"))!.blocks[0]!.rows.slice(0, 3).map(r => r.status);
    expect(await statuses()).toEqual(["Failed", "Stopped", "Planning"]);
    // A completion predating the family's last change is stale to the list.
    db.prepare("UPDATE task SET updated_at=? WHERE id='t4000'").run(new Date(now.getTime() + 1).toISOString());
    const access = { principal: "operator" as const, repos: [repo] };
    const receipt = assignmentOf(store, "t4000", now, access)!.receipt!;
    db.prepare(`INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source)
      VALUES(?,'operator:reader',?,'t4000',1,'assignment handoff checked',?,'work')`).run(now.toISOString(), repo, receipt.digest);
    const listWord = () => workIndexPage(store, now, access, { roots: ["t4000"] }).items[0]!.status.label;
    expect(listWord()).toBe("Failed");
    expect((await statuses())[0]).toBe("Failed");
    db.prepare("UPDATE task SET updated_at=? WHERE id='t4000'").run(now.toISOString());
    expect(listWord()).toBe("Complete");
    expect((await statuses())[0]).toBe("Complete");
    const readBoard = (id: string) => readPageBlocks(store, repo, board.replace("global", id), request, now);
    const foreign = await readBoard("proj:0123456789abcdef");
    expect(foreign?.blocks[0]).toMatchObject({ state: "unavailable", rows: [] });
    expect(foreign).toEqual(await readBoard("proj:ffffffffffffffff"));
    db.prepare("UPDATE task SET title=? WHERE rowid BETWEEN 3900 AND 4000").run("\u0001".repeat(2000));
    const large = (await refresh("0,2,3"))!;
    expect(Buffer.byteLength(JSON.stringify({ ok: true, result: large }))).toBeLessThanOrEqual(48 * 1024);
    expect(large.blocks.every(b => b.truncated)).toBe(true);
    expect(large.blocks.flatMap(b => b.rows).length).toBeLessThan(60);
  } finally { store.close(); }
});
