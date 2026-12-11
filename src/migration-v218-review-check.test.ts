/**
 * Schema v218 migration test: `project_review_check` (Slice 4, plan-v2 §2.3).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, type Database } from "./store.js";
import { ENGINE_DIRTY_OVERFLOW_KEY, ENGINE_DIRTY_SPAN_CAP } from "./engine-triggers-schema.js";
import { projectReviewCheckShapeProblem } from "./review-check-schema.js";
import { approveReviewCheck, liveReviewCheck } from "./review-checks.js";
import { v215Schema } from "../test/schema-history.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Database };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeV215Db(): string {
  const dir = mkdtempSync(join(tmpdir(), "so-v218-mig-"));
  dirs.push(dir);
  const file = join(dir, "orders.db");
  const db = new DatabaseSync(file);
  db.exec(v215Schema());
  db.prepare("INSERT INTO schema_version (version) VALUES (215)").run();
  db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
    .run(randomUUID(), randomBytes(16).toString("hex"), "2026-12-10T00:00:00.000Z");
  db.close();
  return file;
}

describe("schema v218 (project_review_check)", () => {
  test("upgrades v215 to v218 cleanly, matches baseline shape, is idempotent, and is update-safe", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(218);
    expect(BASELINE_SCHEMA_VERSION).toBeGreaterThanOrEqual(218);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(216);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(217);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(218);

    const file = makeV215Db();
    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(projectReviewCheckShapeProblem(store.handle)).toBeNull();
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);

      // Verify CHECK constraints: shell vs files, purpose = 'review-only', partial unique live index.
      const now = "2026-12-10T20:00:00.000Z";
      store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'quick', 'shell', 'npm test', NULL, '[]', '[]', 0, 'none', 60000, 'review-only', 'abc', 'alex', ?)`).run(now);
      // Duplicate live (repo, command_id) refused:
      expect(() => store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'quick', 'shell', 'npm test', NULL, '[]', '[]', 0, 'none', 60000, 'review-only', 'def', 'alex', ?)`).run(now)).toThrow();
      // Wrong purpose refused:
      expect(() => store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'bad', 'shell', 'npm test', NULL, '[]', '[]', 0, 'none', 60000, 'build', 'ghi', 'alex', ?)`).run(now)).toThrow();
      // Mixed kind (shell + binary) refused:
      expect(() => store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'mix', 'shell', 'npm test', 'vitest', '[]', '[]', 0, 'none', 60000, 'review-only', 'jkl', 'alex', ?)`).run(now)).toThrow();
    } finally {
      store.close();
    }

    // Reopening is idempotent.
    const reopened = openStore(file);
    try {
      expect(readSchemaVersion(reopened.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(projectReviewCheckShapeProblem(reopened.handle)).toBeNull();
    } finally {
      reopened.close();
    }
  });

  test("upgrades release-0.9.164's exact v217 schema (v216 wait-until-landed + v217 dispatch_skip) cleanly to v218 while preserving live data", () => {
    // Exact release-0.9.164 BASELINE_SHAPE_SHA256 (verified from branch release-0.9.164:src/store-baseline.ts).
    const RELEASE_09164_V217_SHAPE_SHA256 = "84f807742ec45fc91e1592d832c99cc0904e84baccee3b71592b3b731b8a355c";

    const dir = mkdtempSync(join(tmpdir(), "so-v217-to-v218-"));
    dirs.push(dir);
    const file = join(dir, "orders.db");

    const nowIso = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
    const underCap = `COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) < ${ENGINE_DIRTY_SPAN_CAP}`;
    const atOrOverCap = `COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) >= ${ENGINE_DIRTY_SPAN_CAP}`;
    const dirtyInsert = (kind: "task_id" | "blocker_task", keyExpr: string, extraWhere?: string) => {
      const overCond = extraWhere === undefined ? atOrOverCap : `(${extraWhere}) AND ${atOrOverCap}`;
      const underCond = extraWhere === undefined ? underCap : `(${extraWhere}) AND ${underCap}`;
      return [
        `INSERT INTO housekeeping_cursor(key,value,updated_at) SELECT '${ENGINE_DIRTY_OVERFLOW_KEY}','1',${nowIso} WHERE ${overCond} ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(housekeeping_cursor.value AS INTEGER)+1 AS TEXT),updated_at=excluded.updated_at;`,
        `INSERT INTO engine_dirty(kind,key_id,created_at) SELECT '${kind}',${keyExpr},${nowIso} WHERE ${underCond};`,
      ].join(" ");
    };
    const runTaskId = (col: "NEW.run_id" | "OLD.run_id") =>
      `(SELECT tr.external_id FROM run r JOIN task_ref tr ON tr.id = r.task_ref WHERE r.id = ${col} AND tr.backend = 'built-in')`;

    const v216TaskEdgeDdl = `CREATE TABLE task_edge (
  blocked TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  blocker TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE, until_landed INTEGER NOT NULL DEFAULT 0 CHECK (until_landed IN (0, 1)),
  PRIMARY KEY (blocked, blocker),
  CHECK (blocked <> blocker)
)`;
    const v214TaskEdgeDdl = `CREATE TABLE task_edge (
  blocked TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  blocker TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  PRIMARY KEY (blocked, blocker),
  CHECK (blocked <> blocker)
)`;
    const v216LandedCleanupDdl = `CREATE TABLE landed_cleanup (
  id          INTEGER PRIMARY KEY,
  repo        TEXT NOT NULL,
  task_id     TEXT,
  run_id      INTEGER,
  receipt     TEXT,
  head        TEXT NOT NULL,
  how         TEXT NOT NULL CHECK (how IN ('merged', 'in-main', 'content-in-main')),
  reason      TEXT NOT NULL,
  completed   INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  finished_at TEXT
, trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1)))`;
    const v214LandedCleanupDdl = `CREATE TABLE landed_cleanup (
  id          INTEGER PRIMARY KEY,
  repo        TEXT NOT NULL,
  task_id     TEXT,
  run_id      INTEGER,
  receipt     TEXT,
  head        TEXT NOT NULL,
  how         TEXT NOT NULL CHECK (how IN ('merged', 'in-main', 'content-in-main')),
  reason      TEXT NOT NULL,
  completed   INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  actor       TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  finished_at TEXT
)`;

    let v217Sql = v215Schema();
    expect(v217Sql).toContain(v214TaskEdgeDdl);
    expect(v217Sql).toContain(v214LandedCleanupDdl);
    v217Sql = v217Sql.replace(v214TaskEdgeDdl, v216TaskEdgeDdl);
    v217Sql = v217Sql.replace(v214LandedCleanupDdl, v216LandedCleanupDdl);

    const db = new DatabaseSync(file);
    db.exec(v217Sql);
    db.exec(`CREATE INDEX landed_cleanup_by_task ON landed_cleanup(task_id) WHERE task_id IS NOT NULL;`);
    db.exec([
      `CREATE TRIGGER engine_dirty_task_edge_until_landed_upd AFTER UPDATE OF until_landed ON task_edge WHEN OLD.until_landed IS NOT NEW.until_landed BEGIN ${dirtyInsert("task_id", "NEW.blocked")} END`,
      `CREATE TRIGGER engine_dirty_landed_cleanup_ins AFTER INSERT ON landed_cleanup WHEN NEW.run_id IS NOT NULL AND NEW.trusted = 1 AND ${runTaskId("NEW.run_id")} IS NOT NULL BEGIN ${dirtyInsert("blocker_task", runTaskId("NEW.run_id"))} END`,
      `CREATE TRIGGER engine_dirty_landed_cleanup_upd AFTER UPDATE OF trusted, run_id ON landed_cleanup WHEN OLD.trusted IS NOT NEW.trusted OR OLD.run_id IS NOT NEW.run_id BEGIN ${dirtyInsert("blocker_task", runTaskId("NEW.run_id"), `NEW.run_id IS NOT NULL AND ${runTaskId("NEW.run_id")} IS NOT NULL`)} ${dirtyInsert("blocker_task", runTaskId("OLD.run_id"), `OLD.run_id IS NOT NULL AND OLD.run_id IS NOT NEW.run_id AND ${runTaskId("OLD.run_id")} IS NOT NULL`)} END`,
      `CREATE TRIGGER engine_dirty_landed_cleanup_del AFTER DELETE ON landed_cleanup WHEN OLD.run_id IS NOT NULL AND OLD.trusted = 1 AND ${runTaskId("OLD.run_id")} IS NOT NULL BEGIN ${dirtyInsert("blocker_task", runTaskId("OLD.run_id"))} END`,
    ].join(";\n") + ";");
    db.exec(`CREATE TABLE dispatch_skip (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  reason     TEXT NOT NULL,
  detail     TEXT,
  first_seen TEXT NOT NULL,
  last_seen  TEXT NOT NULL,
  ended_at   TEXT,
  count      INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1)
);
CREATE UNIQUE INDEX dispatch_skip_open ON dispatch_skip (task_ref, reason) WHERE ended_at IS NULL;
CREATE INDEX dispatch_skip_by_task ON dispatch_skip (task_ref, first_seen, id);`);
    db.prepare("INSERT INTO schema_version (version) VALUES (217)").run();
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
      .run(randomUUID(), randomBytes(16).toString("hex"), "2026-12-10T00:00:00.000Z");

    // Prove the pre-upgrade fixture matches release-0.9.164's exact v217 schema shape hash!
    expect(schemaShape(db)).toBe(RELEASE_09164_V217_SHAPE_SHA256);

    // Seed live v216 + v217 rows before upgrade.
    const t0 = "2026-12-10T18:00:00.000Z";
    db.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-blocker', 'Blocker', 'queued', ?, ?)").run(t0, t0);
    db.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-blocked', 'Blocked', 'queued', ?, ?)").run(t0, t0);
    db.prepare("INSERT INTO task_edge (blocked, blocker, until_landed) VALUES ('t-blocked', 't-blocker', 1)").run();
    const refId = Number(db.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', 't-blocked', '/repo')").run().lastInsertRowid);
    db.prepare("INSERT INTO dispatch_skip (task_ref, reason, detail, first_seen, last_seen, count) VALUES (?, 'waiting-landed', 'awaiting t-blocker', ?, ?, 3)").run(refId, t0, t0);
    db.prepare("INSERT INTO landed_cleanup (repo, task_id, head, how, reason, completed, actor, created_at, trusted) VALUES ('/repo', 't-blocker', ?, 'merged', 'landed', 1, 'alex', ?, 1)").run("a".repeat(40), t0);
    db.close();

    expect(updateSafeSchema(217)).toBe(true);

    // Upgrade v217 -> v218 via openStore.
    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(projectReviewCheckShapeProblem(store.handle)).toBeNull();

      // All v216 + v217 live data, columns, tables, and triggers survive intact.
      const edgeRow = store.handle.prepare("SELECT blocked, blocker, until_landed FROM task_edge WHERE blocked = 't-blocked'").get();
      expect(edgeRow).toEqual({ blocked: "t-blocked", blocker: "t-blocker", until_landed: 1 });
      const skipRow = store.handle.prepare("SELECT reason, detail, count FROM dispatch_skip WHERE task_ref = ?").get(refId);
      expect(skipRow).toEqual({ reason: "waiting-landed", detail: "awaiting t-blocker", count: 3 });
      const landedRow = store.handle.prepare("SELECT task_id, trusted FROM landed_cleanup WHERE task_id = 't-blocker'").get();
      expect(landedRow).toEqual({ task_id: "t-blocker", trusted: 1 });

      // New v218 review checks work on the upgraded DB.
      const approved = approveReviewCheck(store, {
        repo: "/repo",
        commandId: "quick",
        kind: "shell",
        command: "npm test",
        approvedBy: "alex",
      }, new Date("2026-12-10T21:00:00.000Z"));
      expect(approved.ok).toBe(true);
      expect(liveReviewCheck(store, "/repo", "quick")?.command).toBe("npm test");

      expect(store.handle.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      store.close();
    }

    // Reopening the upgraded v217->v218 DB is idempotent.
    const reopened = openStore(file);
    try {
      expect(readSchemaVersion(reopened.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(projectReviewCheckShapeProblem(reopened.handle)).toBeNull();
      expect(liveReviewCheck(reopened, "/repo", "quick")?.command).toBe("npm test");
    } finally {
      reopened.close();
    }
  });
});
