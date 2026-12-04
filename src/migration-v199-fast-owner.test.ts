/** v199: owner_mode, pending_local_land, and project_network.recovery_network_json preserve rows and resume atomically. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V198_SHAPE_SHA256, v198Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function oldFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "fast-owner-migration-")); dirs.push(dir);
  const file = join(dir, "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v198Schema()); expect(schemaShape(raw as never)).toBe(V198_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (198)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.prepare("INSERT INTO project_network (repo, network_json, updated_at, updated_by) VALUES ('/repo/a', ?, '2026-12-04T00:00:00.000Z', 'alex')")
    .run(JSON.stringify({ mode: "allowlist", hosts: [], loopback: "proxy-only" }));
  raw.close(); return file;
}

test("v198 migrates to v199 preserving project_network rows and triggers", () => {
  const file = oldFile(), store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    const row = store.handle.prepare("SELECT repo, network_json, recovery_network_json FROM project_network WHERE repo = '/repo/a'").get();
    expect(row).toEqual({ repo: "/repo/a", network_json: JSON.stringify({ mode: "allowlist", hosts: [], loopback: "proxy-only" }), recovery_network_json: null });
    expect(store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'project_network' ORDER BY name").all())
      .toEqual([{ name: "flexible_interactive_network_insert" }, { name: "flexible_interactive_network_update" }]);
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }
  const reopened = openStore(file); expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256); reopened.close();
});

test("a crash in fast-owner rolls back atomically and reopening resumes without loss", () => {
  const file = oldFile();
  expect(() => openStore(file, { migrationStep: step => { if (step === "fast-owner") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -198 });
  expect(raw.prepare("PRAGMA table_info(project_network)").all().map(row => row.name)).not.toContain("recovery_network_json");
  raw.close();
  const store = openStore(file);
  expect(store.handle.prepare("SELECT repo, recovery_network_json FROM project_network WHERE repo = '/repo/a'").get()).toEqual({ repo: "/repo/a", recovery_network_json: null });
  store.close();
});

test("an unknown project_network shape refuses without discarding rows", () => {
  const file = oldFile(), raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE project_network ADD COLUMN unexpected TEXT");
  raw.close();
  expect(() => openStore(file)).toThrow(/project_network.*unknown shape/);
  const kept = new DatabaseSync(file);
  expect(kept.prepare("SELECT COUNT(*) AS n FROM project_network").get()?.n).toBe(1);
  kept.close();
});
