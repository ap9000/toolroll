import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";
import { v229Schema, V229_SHAPE_SHA256 } from "../test/schema-history.js";

test("v230 preserves the old board row and admits a v229 writer", () => {
  const dir = mkdtempSync(join(tmpdir(), "board-v230-"));
  try {
    const file = join(dir, "orders.db");
    const db = new DatabaseSync(file);
    db.exec(v229Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V229_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (229)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
      .run(randomUUID(), randomUUID().replaceAll("-", ""), new Date().toISOString());
    const insert = "INSERT INTO agent_now(task_ref,run,attempt_key,state,state_at,transcript_at) VALUES (?, ?, 'key', 'busy', 'then', 'then')";
    db.exec("PRAGMA foreign_keys=OFF");
    // The task and run the row belongs to: a later step rebuilds a table and checks that every reference holds.
    db.exec("INSERT INTO task_ref (id, backend, external_id) VALUES (1, 'built-in', 't-now')");
    db.exec("INSERT INTO run (id, task_ref, lease_id, runner, branch, worktree, started_at) VALUES (1, 1, 'lease', 'worker', 'so/t-now', '/w', 'then')");
    db.prepare(insert).run(1, 1);
    db.close();
    const store = openStore(file);
    try {
      const names = store.handle.prepare("PRAGMA table_info(agent_now)").all().map(row => row["name"]);
      expect(names).not.toContain("helpers_active");
      expect(names).not.toContain("helper_at");
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("SELECT said, attempt_key, plan_json, live_offset FROM agent_now").get())
        .toEqual({ said: null, attempt_key: "key", plan_json: null, live_offset: null });
      store.handle.exec("PRAGMA foreign_keys=OFF");
      store.handle.prepare(insert).run(2, 2);
      expect(store.handle.prepare("SELECT intent_at FROM agent_now WHERE run=2").get()).toEqual({ intent_at: null });
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
