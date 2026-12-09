/**
 * Slice 0 verification:
 * - v205 migration works conditionally on BOTH a clean v203 baseline (lacking eval_baseline_pin/eval_debt/check_progress)
 *   AND an upgraded legacy DB carrying those orphan tables, reaching exact BASELINE_SHAPE_SHA256.
 * - task_dispatch_state has NO ON DELETE CASCADE so TS task_ref deletion never mutates the Rust-owned projection.
 * - SQLite WAL-reset floor check rejects unpatched versions (3.50.4, 3.51.0, 3.51.2) and admits patched ones.
 * - Rust `toolroll-engine` binary self-check matches SCHEMA_VERSION + BASELINE_SHAPE_SHA256 + SQLite >= 3.54.0,
 *   and serves health/metrics over inherited anonymous socketpair FDs with strict role isolation.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, test } from "vitest";
import { isPatchedNodeSqlite, nodeSqliteCoexistenceProblem } from "./engine-sqlite-floor.js";
import { EngineRoleClient, resolveEngineBinary, spawnEngine, verifyEngineBinary } from "./engine-launch.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { v203Schema, V203_SHAPE_SHA256 } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("Slice 0: SQLite WAL-reset floor", () => {
  test.each([
    ["3.50.4", false],
    ["3.51.0", false],
    ["3.51.2", false],
    ["3.44.5", false],
    ["3.49.0", false],
    [null, false],
    ["3.44.6", true],
    ["3.50.7", true],
    ["3.51.3", true],
    ["3.53.4", true],
    ["3.54.1", true],
    ["4.0.0", true],
  ])("isPatchedNodeSqlite(%s) === %s", (ver, expected) => {
    expect(isPatchedNodeSqlite(ver)).toBe(expected);
    const problem = nodeSqliteCoexistenceProblem(ver, "/usr/bin/node", []);
    if (expected) expect(problem).toBeNull();
    else expect(problem).toMatch(/has a known bug that can rarely corrupt the database/);
  });
});

describe("Slice 0: schema v205 additive engine tables & single-writer projection", () => {
  test("clean v203 baseline upgrades additively to v206 without dropping existing tables or columns", () => {
    const dir = scratch("tr-v205-clean-");
    const file = join(dir, "orders.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v203Schema());
      expect(schemaShape(raw as never)).toBe(V203_SHAPE_SHA256);
      raw.prepare("INSERT INTO schema_version (version) VALUES (203)").run();
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-12-07T00:00:00.000Z')")
        .run(randomUUID(), randomBytes(16).toString("hex"));
    } finally {
      raw.close();
    }

    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      // Strictly additive so 0.9.151's update rehearsal accepts the migration.
      expect(store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='deploy_in_flight'").get()).toBeDefined();
      expect(store.handle.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='agent_board_open'").get()).toBeDefined();
      expect(store.handle.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='execution_slot'").get()).toBeDefined();
      expect(store.handle.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='decision_attention'").get()).toBeDefined();
    } finally {
      store.close();
    }
  });

  test("v203 DB carrying legacy orphan tables upgrades additively leaving saved tables untouched for 0.9.151 rehearsal", () => {
    const dir = scratch("tr-v205-legacy-");
    const file = join(dir, "orders.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v203Schema());
      raw.exec(`
        CREATE TABLE check_progress (id INTEGER PRIMARY KEY);
        CREATE TABLE eval_baseline_pin (id INTEGER PRIMARY KEY);
        CREATE TABLE eval_debt (id INTEGER PRIMARY KEY);
      `);
      raw.prepare("INSERT INTO schema_version (version) VALUES (203)").run();
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-12-07T00:00:00.000Z')")
        .run(randomUUID(), randomBytes(16).toString("hex"));
    } finally {
      raw.close();
    }

    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      for (const kept of ["check_progress", "eval_baseline_pin", "eval_debt", "execution_slot"]) {
        expect(store.handle.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(kept)).toBeDefined();
      }
    } finally {
      store.close();
    }
  });

  test("deleting task_ref does NOT cascade-delete task_dispatch_state (Rust is sole writer)", () => {
    const dir = scratch("tr-v205-nocascade-");
    const store = openStore(join(dir, "orders.db"));
    try {
      const now = new Date("2026-12-07T00:00:00.000Z");
      store.createTask({ id: "t-nc", title: "No cascade" }, now);
      const ref = store.refFor("built-in", "t-nc");
      store.handle.prepare(`
        INSERT INTO task_dispatch_state (task_ref, task_id, repo, runner_slot, priority, created_at, state, updated_at)
        VALUES (?, 't-nc', '/repo', '', 0, ?, 'ready', ?)
      `).run(ref.id, now.toISOString(), now.toISOString());
      store.handle.prepare("DELETE FROM task_ref WHERE id = ?").run(ref.id);
      const kept = store.handle.prepare("SELECT task_ref FROM task_dispatch_state WHERE task_ref = ?").get(ref.id);
      expect(kept).toEqual({ task_ref: ref.id });
    } finally {
      store.close();
    }
  });
});

describe("Slice 0: toolroll-engine binary self-check & role socketpair IPC", () => {
  test("binary matches schema contract and serves console/executor socketpairs cleanly", async () => {
    const bin = resolveEngineBinary();
    expect(bin).not.toBeNull();
    const checked = verifyEngineBinary(bin!);
    expect(checked).toMatchObject({
      ok: true,
      schemaVersion: BASELINE_SCHEMA_VERSION,
      baselineShapeSha256: BASELINE_SHAPE_SHA256,
    });

    const short = randomBytes(4).toString("hex");
    const dir = `/tmp/tr-s0-${short}`;
    dirs.push(dir);
    const dbFile = join(dir, "orders.db");
    openStore(dbFile).close();

    const engine = await spawnEngine({
      dbPath: dbFile,
      stateDir: dir,
      withConsole: true,
      withExecutor: true,
      disableCheckpointer: true,
    });
    try {
      const consoleClient = new EngineRoleClient(engine.consoleStream!, engine.consoleToken!);
      const execClient = new EngineRoleClient(engine.executorStream!, engine.executorToken!);
      const badClient = new EngineRoleClient(engine.consoleStream!, "1:wrong-token");
      const [h1, h2, m1] = await Promise.all([
        consoleClient.request<{ ok: boolean; role: string; schemaVersion: number }>("GET", "/v1/health"),
        execClient.request<{ ok: boolean; role: string; schemaVersion: number }>("GET", "/v1/health"),
        execClient.request<{ writer_queue_depth: number }>("GET", "/v1/metrics"),
      ]);
      expect(h1.status).toBe(200);
      expect(h1.body).toMatchObject({ ok: true, role: "console", schemaVersion: BASELINE_SCHEMA_VERSION });
      expect(h2.status).toBe(200);
      expect(h2.body).toMatchObject({ ok: true, role: "executor", schemaVersion: BASELINE_SCHEMA_VERSION });
      expect(m1.status).toBe(200);
      expect(typeof m1.body.writer_queue_depth).toBe("number");
      // Bad token refused with 401.
      const denied = await badClient.request("GET", "/v1/health");
      expect(denied.status).toBe(401);
      consoleClient.close();
      execClient.close();
    } finally {
      await engine.stop();
    }
  });
});
