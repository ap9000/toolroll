/**
 * Query-plan and semantics regression tests for `assignmentCatchUp` (`src/assignment-brief.ts`):
 * - M5: verifies that the batched recursive decision query drives from `json_each` seeds into the unique
 *   `(backend, external_id)` lookup (`sqlite_autoindex_task_ref_1`) and drives the recursive step from `family`
 *   into `work_family_parent (backend=? AND revision_of=? AND repo=?)`, with zero `task_ref (backend=?)` scans.
 * - Verifies that the batched run-handoff query drives from `json_each` into `run` and `task_ref` primary keys.
 * - Verifies exact family decision resolution across revision chains, `NULL` repos, top-3 ordering (unanswered first),
 *   and total omission counts.
 */
import { describe, expect, test } from "vitest";
import { assignmentCatchUp } from "./assignment-brief.js";
import { openStore } from "./store.js";

const NOW = new Date("2026-12-01T12:00:00.000Z");

describe("assignmentCatchUp batched queries (M5)", () => {
  test("drives batched decision and handoff queries from json_each seeds via unique/PK indexes with no task_ref(backend=?) scan", () => {
    const store = openStore(":memory:");
    try {
      const db = store.handle;
      const t0 = "2026-12-01T10:00:00.000Z";
      const repo = "/repo/alpha";

      // Seed 1,000 unrelated task_refs plus a multi-revision family with 4 decisions (1 open, 3 answered) and a handoff.
      store.transact(() => {
        const insTask = db.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'done', ?, ?)");
        const insRef = db.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', ?, ?)");
        for (let i = 1; i <= 1_000; i++) insRef.run(`noise-${i}`, repo);

        insTask.run("root-1", "Root task", t0, t0);
        const rootRef = Number(insRef.run("root-1", repo).lastInsertRowid);
        const run1 = Number(
          db.prepare("INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, outcome, handoff, started_at, finished_at) VALUES (?, 'l1', 'r1', 'builder', 'b1', '/tmp/w1', 'built', 'Root handoff', ?, ?)")
            .run(rootRef, t0, t0).lastInsertRowid,
        );
        const art1 = Number(
          db.prepare("INSERT INTO artifact (run, kind, key, bytes_original, bytes_stored, truncated, sha256, capture, created_at) VALUES (?, 'revision-brief', 'brief', 10, 10, 0, 'aa', 'full', ?)")
            .run(run1, t0).lastInsertRowid,
        );
        insTask.run("rev-1", "Revision task", t0, t0);
        const revRef = Number(
          db.prepare("INSERT INTO task_ref (backend, external_id, repo, revision_of, revision_brief_artifact) VALUES ('built-in', 'rev-1', ?, 'root-1', ?)")
            .run(repo, art1).lastInsertRowid,
        );
        const run2 = Number(
          db.prepare("INSERT INTO run (task_ref, lease_id, runner, role, branch, worktree, outcome, handoff, started_at, finished_at) VALUES (?, 'l2', 'r1', 'builder', 'b2', '/tmp/w2', 'built', 'Revision handoff', ?, ?)")
            .run(revRef, t0, t0).lastInsertRowid,
        );
        // 3 answered decisions on root + 1 open decision on revision -> top 3 keeps open first + 2 newest answered; omits 1.
        const insDec = db.prepare("INSERT INTO decision (run, urgency, state, recap, question, options, recommendation, created_at, answered_at, choice) VALUES (?, 'blocking', ?, 'r', ?, '[\"a\",\"b\"]', 'a', ?, ?, ?)");
        insDec.run(run1, "answered", "Q1 oldest", t0, t0, "a");
        insDec.run(run1, "answered", "Q2 middle", t0, t0, "a");
        insDec.run(run1, "answered", "Q3 newer", t0, t0, "b");
        insDec.run(run2, "open", "Q4 open on revision", t0, null, null);
      });

      // Capture the exact SQL statements prepared by assignmentCatchUp at runtime so EXPLAIN checks production SQL.
      const captured: { sql: string; params: unknown[] }[] = [];
      const origPrepare = db.prepare.bind(db);
      db.prepare = ((sql: string) => {
        const stmt = origPrepare(sql);
        if (sql.includes("WITH RECURSIVE seeds") || sql.includes("substr(r.handoff")) {
          const origAll = stmt.all.bind(stmt);
          stmt.all = (...params: unknown[]) => {
            captured.push({ sql, params });
            return origAll(...params);
          };
        }
        return stmt;
      }) as typeof db.prepare;

      let brief: ReturnType<typeof assignmentCatchUp>;
      try {
        brief = assignmentCatchUp(store, NOW, { principal: "operator", repos: [repo] }, { limit: 6 });
      } finally {
        db.prepare = origPrepare;
      }

      // Verify exact family decision & handoff results.
      expect(brief.assignments).toHaveLength(1);
      expect(brief.assignments[0]!.rootId).toBe("root-1");
      expect(brief.assignments[0]!.outcome).toBe("Revision handoff");
      expect(brief.assignments[0]!.decisions.map(d => d.question)).toEqual([
        "Q4 open on revision",
        "Q3 newer",
        "Q2 middle",
      ]);
      expect(brief.omissions.decisions).toBe(1);

      // Verify EXPLAIN QUERY PLAN on the exact captured production SQL statements.
      const decisionQuery = captured.find(q => q.sql.includes("WITH RECURSIVE seeds"));
      const handoffQuery = captured.find(q => q.sql.includes("substr(r.handoff"));
      expect(decisionQuery).toBeDefined();
      expect(handoffQuery).toBeDefined();

      const decisionPlan = db.prepare(`EXPLAIN QUERY PLAN ${decisionQuery!.sql}`).all(...decisionQuery!.params).map(r => String(r["detail"]));
      expect(decisionPlan.some(line => line.includes("SEARCH t USING INDEX sqlite_autoindex_task_ref_1 (backend=? AND external_id=?)"))).toBe(true);
      expect(decisionPlan.some(line => line.includes("SEARCH t USING INDEX work_family_parent (backend=? AND revision_of=? AND repo=?)"))).toBe(true);
      expect(decisionPlan.some(line => line.includes("work_family_parent (backend=?)"))).toBe(false);

      const handoffPlan = db.prepare(`EXPLAIN QUERY PLAN ${handoffQuery!.sql}`).all(...handoffQuery!.params).map(r => String(r["detail"]));
      expect(handoffPlan.some(line => line.includes("SEARCH r USING INTEGER PRIMARY KEY (rowid=?)"))).toBe(true);
      expect(handoffPlan.some(line => line.includes("SEARCH t USING INTEGER PRIMARY KEY (rowid=?)"))).toBe(true);
      expect(handoffPlan.some(line => line.includes("work_family_parent (backend=?)"))).toBe(false);
    } finally {
      store.close();
    }
  });
});
