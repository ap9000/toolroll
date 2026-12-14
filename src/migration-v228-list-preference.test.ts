import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";
import { v227Schema, V227_SHAPE_SHA256 } from "../test/schema-history.js";

test("a v227 workspace gains empty list preferences, survives reopening and rejects damaged tables", () => {
  const dir = mkdtempSync(join(tmpdir(), "list-v228-"));
  try {
    const file = join(dir, "orders.db");
    const db = new DatabaseSync(file);
    db.exec(v227Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V227_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version (version) VALUES (227)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
      .run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
    db.close();
    const store = openStore(file);
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT * FROM list_preference").all()).toEqual([]);
    store.handle.prepare("INSERT INTO list_preference VALUES (?, ?, 'pinned')").run("alex", "a".repeat(64));
    store.close();
    const reopened = openStore(file);
    expect(reopened.handle.prepare("SELECT state FROM list_preference").get()).toEqual({ state: "pinned" });
    reopened.handle.exec("DROP TABLE list_preference");
    reopened.close();
    expect(() => openStore(file)).toThrow(/list_preference/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
