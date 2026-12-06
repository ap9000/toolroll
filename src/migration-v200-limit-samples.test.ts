/** v200: provider_limit_sample is added beside provider_limit, keeping every existing row; a fresh file has it at once;
 * a re-run changes nothing; a crash rolls back and resumes; an unknown table or index by its name is refused. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, providerLimitSamples, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V199_SHAPE_SHA256, v199Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "limit-sample-migration-")); dirs.push(dir); return dir; };

/** A file exactly as the v199 baseline made it, with a provider_limit reading. */
function oldFile(): string {
  const file = join(scratch(), "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v199Schema()); expect(schemaShape(raw as never)).toBe(V199_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (199)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.exec("INSERT INTO provider_limit (provider, window, used_percent, window_minutes, resets_at, reached, plan, observed_at) VALUES ('claude', 'five_hour', 42, 300, NULL, 0, 'max', '2026-12-05T00:00:00.000Z')");
  raw.close(); return file;
}

test("v200 is update-safe, and a fresh file is created at the current version with the table and no migration", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(200);
  expect(UPDATE_SAFE_MIGRATIONS).toContain(200);
  expect(updateSafeSchema(199)).toBe(true);
  const steps: string[] = [];
  const store = openStore(join(scratch(), "fresh.db"), { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toEqual([]);
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(providerLimitSamples(store, "claude", "five_hour", new Date(0))).toEqual([]);
  } finally { store.close(); }
});

test("v199 migrates to v200 keeping provider_limit, and reopening runs nothing again", () => {
  const file = oldFile(), steps: string[] = [];
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toContain("limit-samples");
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.providerLimits()).toEqual([{ provider: "claude", window: "five_hour", usedPercent: 42, windowMinutes: 300, resetsAt: null, reached: false, plan: "max", observedAt: "2026-12-05T00:00:00.000Z" }]);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM provider_limit_sample").get()?.["n"]).toBe(0);
    expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
  } finally { store.close(); }
  const again: string[] = [];
  const reopened = openStore(file, { migrationStep: step => again.push(step) });
  try {
    expect(again).toEqual([]);
    expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256);
  } finally { reopened.close(); }
});

test("a crash in limit-samples rolls back atomically; reopening resumes; a step already done is not redone", () => {
  const file = oldFile();
  expect(() => openStore(file, { migrationStep: step => { if (step === "limit-samples") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -199 });
  expect(raw.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'provider_limit_sample%'").all()).toEqual([]);
  raw.close();
  const store = openStore(file);
  try {
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.providerLimits()).toHaveLength(1);
  } finally { store.close(); }
});

test.each([
  ["table", "CREATE TABLE provider_limit_sample (id INTEGER PRIMARY KEY, provider TEXT, extra TEXT)", /provider_limit_sample table has an unknown shape/],
  ["index", "CREATE TABLE provider_limit_sample (\n  id             INTEGER PRIMARY KEY AUTOINCREMENT,\n  provider       TEXT NOT NULL,\n  window         TEXT NOT NULL,\n  used_percent   REAL NOT NULL,\n  window_minutes INTEGER,\n  resets_at      TEXT,\n  reached        INTEGER NOT NULL DEFAULT 0 CHECK (reached IN (0, 1)),\n  observed_at    TEXT NOT NULL\n); CREATE INDEX provider_limit_sample_by ON provider_limit_sample (observed_at)", /provider_limit_sample index has an unknown shape/],
])("an unknown %s by v200's name refuses without changing the file", (_what, ddl, refusal) => {
  const file = oldFile(), raw = new DatabaseSync(file);
  raw.exec(ddl);
  raw.exec("INSERT INTO provider_limit_sample (id, provider" + (_what === "index" ? ", window, used_percent, observed_at) VALUES (7, 'claude', 'five_hour', 1, 'x')" : ") VALUES (7, 'claude')"));
  raw.close();
  expect(() => openStore(file)).toThrow(refusal);
  const kept = new DatabaseSync(file, { readOnly: true });
  try {
    expect(readSchemaVersion(kept)).toEqual({ ok: true, version: -199 });
    expect(kept.prepare("SELECT id FROM provider_limit_sample").all()).toEqual([{ id: 7 }]);
    expect(kept.prepare("SELECT COUNT(*) AS n FROM provider_limit").get()?.["n"]).toBe(1);
  } finally { kept.close(); }
});
