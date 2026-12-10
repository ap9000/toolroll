/** v213: Roadmap tables are added additively; a fresh file has them at once; v212 upgrades in place keeping every
 * existing row; reopening runs nothing again; a crash rolls back and resumes; unknown shapes by these names are
 * refused; composite FK rejects cross-board column assignment; zero engine_dirty triggers are added. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V213_ROADMAP_BOARD_DDL } from "./roadmap-schema.js";
import { V212_SHAPE_SHA256, v212Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "roadmap-migration-")); dirs.push(dir); return dir; };

function oldV212File(): string {
  const file = join(scratch(), "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v212Schema());
  expect(schemaShape(raw as never)).toBe(V212_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (212)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.exec("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-v212', 'Keep across v213', 'queued', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')");
  raw.close();
  return file;
}

test("v213 is update-safe, and a fresh file initializes at v213 with roadmap tables and zero engine_dirty triggers on roadmap", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(213);
  expect(UPDATE_SAFE_MIGRATIONS).toContain(213);
  expect(updateSafeSchema(212)).toBe(true);
  expect(updateSafeSchema(210)).toBe(true);
  const steps: string[] = [];
  const store = openStore(join(scratch(), "fresh.db"), { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toEqual([]);
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    const triggers = store.handle.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'trigger' AND tbl_name LIKE 'roadmap_%'").all();
    expect(triggers).toEqual([]);
  } finally { store.close(); }
});

test("v212 migrates directly to v213 keeping existing rows, and reopening runs nothing again", () => {
  const file = oldV212File(), steps: string[] = [];
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toContain("roadmap");
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT id, title FROM task WHERE id = 't-v212'").get()).toEqual({ id: "t-v212", title: "Keep across v213" });
    expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }
  const again: string[] = [];
  const reopened = openStore(file, { migrationStep: step => again.push(step) });
  try {
    expect(again).toEqual([]);
    expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256);
  } finally { reopened.close(); }
});

test("a crash in roadmap step rolls back atomically; reopening resumes cleanly", () => {
  const file = oldV212File();
  expect(() => openStore(file, { migrationStep: step => { if (step === "roadmap") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -212 });
  expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'roadmap_%'").all()).toEqual([]);
  raw.close();
  const store = openStore(file);
  try {
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT id FROM task WHERE id = 't-v212'").get()).toEqual({ id: "t-v212" });
  } finally { store.close(); }
});

test("composite FK on roadmap_item refuses pointing an item at a column on another board", () => {
  const store = openStore(join(scratch(), "fk.db"));
  const now = "2026-12-09T00:00:00.000Z";
  try {
    store.handle.prepare("INSERT INTO roadmap_board (id, repo, name, config_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)").run("global", null, "Roadmap", now, now);
    store.handle.prepare("INSERT INTO roadmap_board (id, repo, name, config_json, created_at, updated_at) VALUES (?, ?, ?, '{}', ?, ?)").run("proj:abc", "/tmp/proj", "Proj", now, now);
    store.handle.prepare("INSERT INTO roadmap_column (id, board_id, name, role, position) VALUES (?, ?, ?, ?, ?)").run("col-global", "global", "Inbox", "inbox", 1000);
    store.handle.prepare("INSERT INTO roadmap_column (id, board_id, name, role, position) VALUES (?, ?, ?, ?, ?)").run("col-proj", "proj:abc", "Inbox", "inbox", 1000);
    expect(() => {
      store.handle.prepare(`INSERT INTO roadmap_item (board_id, column_id, title, created_via, content_provenance, actor_person, position, created_at, updated_at)
        VALUES ('global', 'col-proj', 'Cross-board attempt', 'console', 'person', 'alex', 1000, ?, ?)`).run(now, now);
    }).toThrow(/FOREIGN KEY/);
  } finally { store.close(); }
});

test.each([
  ["table", "CREATE TABLE roadmap_board (id TEXT PRIMARY KEY, extra TEXT)", /roadmap_board table has an unknown shape/],
  ["index", `${V213_ROADMAP_BOARD_DDL}; CREATE INDEX roadmap_board_global_unique ON roadmap_board (name)`, /roadmap_board_global_unique index has an unknown shape/],
])("an unknown %s by v213's name refuses without changing the file", (_what, ddl, refusal) => {
  const file = oldV212File(), raw = new DatabaseSync(file);
  raw.exec(ddl);
  raw.close();
  expect(() => openStore(file)).toThrow(refusal);
  const kept = new DatabaseSync(file, { readOnly: true });
  try {
    expect(readSchemaVersion(kept)).toEqual({ ok: true, version: -212 });
    expect(kept.prepare("SELECT id FROM task WHERE id = 't-v212'").get()).toEqual({ id: "t-v212" });
  } finally { kept.close(); }
});
