/** v216: task_edge.until_landed, landed_cleanup.trusted (with backfill) and landed_cleanup_by_task index preserve rows and resume atomically. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V214_SHAPE_SHA256, v214Schema, V215_SHAPE_SHA256, v215Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function oldV214File(): string {
  const dir = mkdtempSync(join(tmpdir(), "wait-until-landed-migration-")); dirs.push(dir);
  const file = join(dir, "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v214Schema());
  expect(schemaShape(raw as never)).toBe(V214_SHAPE_SHA256);
  raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(214);
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  const at = "2026-12-10T00:00:00.000Z";
  raw.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)").run("parent-1", "Parent", at, at);
  raw.prepare("INSERT INTO task (id, title, state, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?)").run("child-1", "Child", at, at);
  raw.prepare("INSERT INTO task_edge (blocked, blocker) VALUES ('child-1', 'parent-1')").run();
  // Row 1: completed=1 (remote proof auto-completed) -> backfills trusted=1.
  raw.prepare("INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at) VALUES ('/repo/a', 'parent-1', 1, 'r1', ?, 'in-main', 'in main', 1, 'toolroll:landed', ?)")
    .run("a".repeat(40), at);
  // Row 2: completed=0, how='merged' (recorded merge) -> backfills trusted=1.
  raw.prepare("INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at) VALUES ('/repo/a', 'parent-2', 2, 'r2', ?, 'merged', 'merged', 0, 'toolroll:landed', ?)")
    .run("b".repeat(40), at);
  // Row 3: completed=0, how='in-main' (local-main teardown of manually completed task) -> stays trusted=0.
  raw.prepare("INSERT INTO landed_cleanup (repo, task_id, run_id, receipt, head, how, reason, completed, actor, created_at) VALUES ('/repo/a', 'parent-3', 3, 'r3', ?, 'in-main', 'in local main', 0, 'toolroll:landed', ?)")
    .run("c".repeat(40), at);
  raw.close(); return file;
}

test("v214 migrates to v216 preserving task_edge rows, backfilling landed_cleanup.trusted, and indexing landed_cleanup(task_id)", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(216);
  expect(UPDATE_SAFE_MIGRATIONS).toContain(216);
  expect(updateSafeSchema(214)).toBe(true);
  const file = oldV214File(), store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT blocked, blocker, until_landed FROM task_edge").all())
      .toEqual([{ blocked: "child-1", blocker: "parent-1", until_landed: 0 }]);
    expect(store.handle.prepare("SELECT task_id, completed, how, trusted FROM landed_cleanup ORDER BY run_id").all())
      .toEqual([
        { task_id: "parent-1", completed: 1, how: "in-main", trusted: 1 },
        { task_id: "parent-2", completed: 0, how: "merged", trusted: 1 },
        { task_id: "parent-3", completed: 0, how: "in-main", trusted: 0 },
      ]);
    const plan = store.handle.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM landed_cleanup lc WHERE lc.task_id = ?").all("parent-1");
    expect(plan.map(row => String(row["detail"])).join(" ")).toContain("landed_cleanup_by_task");
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    // Coexistence triggers invalidate native task_dispatch_state when until_landed or landed_cleanup.trusted changes.
    store.handle.exec("DELETE FROM engine_dirty");
    const refId = Number(store.refFor("built-in", "parent-1").id);
    const runId = 99;
    store.handle.prepare(
      "INSERT INTO run (id, task_ref, lease_id, runner, branch, worktree, started_at, role) VALUES (?, ?, 'l-99', 'r-1', 'b', '/tmp/w', ?, 'builder')",
    ).run(runId, refId, "2026-12-10T00:01:00.000Z");
    store.handle.prepare(
      "INSERT INTO landed_cleanup (repo, task_id, run_id, head, how, reason, completed, actor, created_at, trusted) VALUES ('/repo/a', 'parent-1', ?, ?, 'in-main', 'local', 0, 'toolroll:landed', ?, 0)",
    ).run(runId, "d".repeat(40), "2026-12-10T00:01:00.000Z");
    // Untrusted insert emits no blocker_task invalidation.
    expect(store.handle.prepare("SELECT kind, key_id FROM engine_dirty WHERE kind = 'blocker_task'").all()).toEqual([]);
    // Promoting trusted 0 -> 1 emits blocker_task invalidation for the run's task.
    store.handle.prepare("UPDATE landed_cleanup SET trusted = 1 WHERE run_id = ?").run(runId);
    expect(store.handle.prepare("SELECT kind, key_id FROM engine_dirty WHERE kind = 'blocker_task'").all())
      .toEqual([{ kind: "blocker_task", key_id: "parent-1" }]);
    // Upgrading an existing edge's until_landed 0 -> 1 invalidates the blocked task.
    store.handle.exec("DELETE FROM engine_dirty");
    store.handle.prepare("UPDATE task_edge SET until_landed = 1 WHERE blocked = 'child-1' AND blocker = 'parent-1'").run();
    expect(store.handle.prepare("SELECT kind, key_id FROM engine_dirty WHERE kind = 'task_id'").all())
      .toEqual([{ kind: "task_id", key_id: "child-1" }]);
  } finally { store.close(); }
  const reopened = openStore(file); expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256); reopened.close();
});

test("a crash in wait-until-landed rolls back atomically and reopening resumes without loss", () => {
  const file = oldV214File();
  expect(() => openStore(file, { migrationStep: step => { if (step === "wait-until-landed") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -214 });
  expect(raw.prepare("PRAGMA table_info(task_edge)").all().map(row => row.name)).not.toContain("until_landed");
  expect(raw.prepare("PRAGMA table_info(landed_cleanup)").all().map(row => row.name)).not.toContain("trusted");
  expect(raw.prepare("SELECT blocked, blocker FROM task_edge").all()).toEqual([{ blocked: "child-1", blocker: "parent-1" }]);
  raw.close();
  const store = openStore(file);
  try {
    expect(store.handle.prepare("SELECT blocked, blocker, until_landed FROM task_edge").all())
      .toEqual([{ blocked: "child-1", blocker: "parent-1", until_landed: 0 }]);
    expect(store.handle.prepare("SELECT task_id, trusted FROM landed_cleanup ORDER BY run_id").all())
      .toEqual([
        { task_id: "parent-1", trusted: 1 },
        { task_id: "parent-2", trusted: 1 },
        { task_id: "parent-3", trusted: 0 },
      ]);
  } finally { store.close(); }
});

test("v215 (0.9.163) migrates cleanly to SCHEMA_VERSION preserving passkey update verb and reaching exact baseline shape", () => {
  expect(updateSafeSchema(215)).toBe(true);
  const dir = mkdtempSync(join(tmpdir(), "wait-until-landed-v215-")); dirs.push(dir);
  const file = join(dir, "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v215Schema());
  expect(schemaShape(raw as never)).toBe(V215_SHAPE_SHA256);
  raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(215);
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.close();
  const store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }
});

test("an unknown task_edge or landed_cleanup shape refuses without discarding rows", () => {
  const file1 = oldV214File(), raw1 = new DatabaseSync(file1);
  raw1.exec("ALTER TABLE task_edge ADD COLUMN unexpected TEXT");
  raw1.close();
  expect(() => openStore(file1)).toThrow(/task_edge.*unknown shape/);
  const kept1 = new DatabaseSync(file1);
  expect(kept1.prepare("SELECT COUNT(*) AS n FROM task_edge").get()?.n).toBe(1);
  kept1.close();

  const file2 = oldV214File(), raw2 = new DatabaseSync(file2);
  raw2.exec("ALTER TABLE landed_cleanup ADD COLUMN unexpected TEXT");
  raw2.close();
  expect(() => openStore(file2)).toThrow(/landed_cleanup.*unknown shape/);
  const kept2 = new DatabaseSync(file2);
  expect(kept2.prepare("SELECT COUNT(*) AS n FROM landed_cleanup").get()?.n).toBe(3);
  kept2.close();
});
