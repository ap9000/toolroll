import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { v230Schema, V230_SHAPE_SHA256 } from "../test/schema-history.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";

test("v231 keeps the ledger and finds one run's history without reading all of it", () => {
  const dir = mkdtempSync(join(tmpdir(), "ledger-v231-"));
  try {
    const file = join(dir, "orders.db");
    const db = new DatabaseSync(file);
    db.exec(v230Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V230_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (230)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
      .run(randomUUID(), randomUUID().replaceAll("-", ""), new Date().toISOString());
    db.exec("PRAGMA foreign_keys=OFF");
    db.prepare("INSERT INTO action_ledger (at, actor, action, outcome, run_id, source) VALUES ('then', 'alex', 'review-follow-up', 'kept', 7, 'access')").run();
    db.close();
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      for (const sql of ["SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ? ORDER BY id LIMIT 1", "SELECT outcome FROM action_ledger WHERE run_id = ? AND action = ? ORDER BY id DESC LIMIT 1"]) {
        expect(store.handle.prepare(sql).get(7, "review-follow-up")).toEqual({ outcome: "kept" });
        expect(String(store.handle.prepare(`EXPLAIN QUERY PLAN ${sql}`).get(7, "review-follow-up")?.["detail"])).toContain("USING INDEX action_ledger_run (run_id=? AND action=?)");
      }
      // A project's own index looks tempting here and reads every entry the project has.
      const inProject = "SELECT id FROM action_ledger INDEXED BY action_ledger_run WHERE repo = ? AND run_id = ? AND action IN (?, ?, ?) ORDER BY id";
      expect(String(store.handle.prepare(`EXPLAIN QUERY PLAN ${inProject}`).get("/shop", 7, "a", "b", "c")?.["detail"])).toContain("action_ledger_run (run_id=? AND action=?)");
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
