/** v210: lead_step is added additively for per-step Lead prompt-cache accounting; a fresh file has it at once;
 * v206 upgrades in place keeping every existing row; reopening runs nothing again; a crash rolls back and resumes;
 * an unknown table or index by its name is refused. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V210_LEAD_STEP_DDL } from "./lead-step-schema.js";
import { V206_SHAPE_SHA256, v206Schema, V209_SHAPE_SHA256, v209Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "lead-step-migration-")); dirs.push(dir); return dir; };

/** A file exactly as the v206 baseline made it, with an existing task row. */
function oldV206File(): string {
  const file = join(scratch(), "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v206Schema());
  expect(schemaShape(raw as never)).toBe(V206_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (206)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.exec("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-v206', 'Keep across v210', 'queued', '2026-12-08T00:00:00.000Z', '2026-12-08T00:00:00.000Z')");
  raw.close();
  return file;
}

test("v210 is update-safe, and a fresh file is created at v210 with lead_step and no migration", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(210);
  expect(UPDATE_SAFE_MIGRATIONS).toContain(210);
  expect(updateSafeSchema(206)).toBe(true);
  const steps: string[] = [];
  const store = openStore(join(scratch(), "fresh.db"), { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toEqual([]);
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_step").get()?.["n"]).toBe(0);
  } finally { store.close(); }
});

test("v209 (0.9.156) migrates directly to v210 keeping existing rows and per-task agents", () => {
  const file = join(scratch(), "orders-v209.db"), raw = new DatabaseSync(file);
  raw.exec(v209Schema());
  expect(schemaShape(raw as never)).toBe(V209_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (209)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.exec("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-v209', 'Keep across v210', 'queued', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')");
  raw.exec("INSERT INTO task_ref (backend, external_id, repo, builder_provider, builder_model) VALUES ('built-in', 't-v209', '/tmp/r', 'codex', 'gpt-6.2-astra')");
  raw.close();
  expect(updateSafeSchema(209)).toBe(true);
  const steps: string[] = [];
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toContain("lead-step");
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.lookupRef("t-v209")).toMatchObject({ builderProvider: "codex", builderModel: "gpt-6.2-astra" });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_step").get()?.["n"]).toBe(0);
  } finally { store.close(); }
});

test("v206 migrates to v210 keeping existing rows, and reopening runs nothing again", () => {
  const file = oldV206File(), steps: string[] = [];
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toContain("lead-step");
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT id, title FROM task WHERE id = 't-v206'").get()).toEqual({ id: "t-v206", title: "Keep across v210" });
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM lead_step").get()?.["n"]).toBe(0);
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

test("a crash in lead-step rolls back atomically; reopening resumes cleanly", () => {
  const file = oldV206File();
  expect(() => openStore(file, { migrationStep: step => { if (step === "lead-step") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -206 });
  expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'lead_step%'").all()).toEqual([]);
  raw.close();
  const store = openStore(file);
  try {
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT id FROM task WHERE id = 't-v206'").get()).toEqual({ id: "t-v206" });
  } finally { store.close(); }
});

test.each([
  ["table", "CREATE TABLE lead_step (id INTEGER PRIMARY KEY, extra TEXT)", /lead_step table has an unknown shape/],
  ["started index", `${V210_LEAD_STEP_DDL}; CREATE INDEX lead_step_by_started ON lead_step (provider)`, /lead_step_by_started index has an unknown shape/],
  ["reply index", `${V210_LEAD_STEP_DDL}; CREATE INDEX lead_step_by_started ON lead_step (started_at); CREATE INDEX lead_step_by_reply ON lead_step (step)`, /lead_step_by_reply index has an unknown shape/],
])("an unknown %s by v210's name refuses without changing the file", (_what, ddl, refusal) => {
  const file = oldV206File(), raw = new DatabaseSync(file);
  raw.exec(ddl);
  raw.close();
  expect(() => openStore(file)).toThrow(refusal);
  const kept = new DatabaseSync(file, { readOnly: true });
  try {
    expect(readSchemaVersion(kept)).toEqual({ ok: true, version: -206 });
    expect(kept.prepare("SELECT id FROM task WHERE id = 't-v206'").get()).toEqual({ id: "t-v206" });
  } finally { kept.close(); }
});
