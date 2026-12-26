import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { V234_SHAPE_SHA256, v234Schema } from "../test/schema-history.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, type Database } from "./store.js";

test("v236 preserves routine and tier choices as automatic and checks new effort values", () => {
  const dir = mkdtempSync(join(tmpdir(), "phase-effort-v236-"));
  try {
    const file = join(dir, "orders.db"), db = new DatabaseSync(file);
    db.exec(v234Schema());
    expect(schemaShape(db as unknown as Database)).toBe(V234_SHAPE_SHA256);
    db.exec("INSERT INTO schema_version VALUES (234)");
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomUUID().replaceAll("-", ""), "2026-12-19T00:00:00.000Z");
    db.exec(`INSERT INTO phase_config VALUES ('installation','plan','codex','gpt-6-astra','2026-12-19','alex');
      INSERT INTO phase_tier_config VALUES ('installation','build','strong','claude','claude-opus-5-5','2026-12-19','alex');`);
    db.close();
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.phaseConfig("installation", "plan")).toMatchObject({ model: "gpt-6-astra", effort: null });
      expect(store.phaseTierConfig("installation", "build", "strong")).toMatchObject({ model: "claude-opus-5-5", effort: null });
      for (const table of ["phase_config", "phase_tier_config"]) {
        expect(() => store.handle.exec(`UPDATE ${table} SET effort = 'persistent' WHERE scope = 'installation'`)).toThrow(/CHECK/);
        const previous = store.handle.prepare("SELECT COALESCE(MAX(seq), 0) AS seq FROM engine_dirty").get()!["seq"] as number;
        store.handle.exec(`UPDATE ${table} SET effort = 'ultra' WHERE scope = 'installation'`);
        expect(store.handle.prepare("SELECT key_id FROM engine_dirty WHERE seq > ? ORDER BY seq LIMIT 1").get(previous)).toEqual({ key_id: "phase_config" });
      }
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
