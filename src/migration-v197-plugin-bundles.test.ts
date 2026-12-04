/** The one-step local-pin migration preserves GitHub rows and resumes atomically. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V196_SHAPE_SHA256, v196Schema } from "../test/schema-history.js";
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function oldFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "plugin-migration-")); dirs.push(dir);
  const file = join(dir, "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v196Schema()); expect(schemaShape(raw as never)).toBe(V196_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (196)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.prepare(`INSERT INTO skill_bundle (id, repo_url, owner, repo_name, branch, pinned_commit, previous_commit, previous_revision, skill_names_json, actor, created_at)
    VALUES ('acme/notes', 'https://github.com/acme/notes', 'acme', 'notes', 'main', ?, ?, 1, '[]', 'owner', '2026-12-03T00:00:00Z')`).run("a".repeat(40), "b".repeat(40));
  raw.close(); return file;
}
test("v196 migrates without losing GitHub pins or rollback pointers; local pins have distinct enforced lengths", () => {
  const file = oldFile(), store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT * FROM skill_bundle").get()).toMatchObject({ id: "acme/notes", pinned_commit: "a".repeat(40), previous_commit: "b".repeat(40), previous_revision: 1, source_kind: "github", metadata_json: "{}", removed_at: null });
    expect(() => store.handle.prepare("UPDATE skill_bundle SET pinned_commit=?").run("f".repeat(64))).toThrow(/CHECK/);
    store.handle.prepare("UPDATE skill_bundle SET source_kind='local', pinned_commit=?, previous_commit=?").run("f".repeat(64), "e".repeat(64));
    for (const field of ["pinned_commit", "previous_commit", "held_commit"]) expect(() => store.handle.prepare(`UPDATE skill_bundle SET ${field}=?`).run("a".repeat(40))).toThrow(/CHECK/);
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }
  const reopened = openStore(file); expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256); reopened.close();
});
test("a crash rolls back the complete new step and reopening resumes without loss", () => {
  const file = oldFile();
  expect(() => openStore(file, { migrationStep: step => { if (step === "plugin-bundles") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -196 });
  expect(raw.prepare("PRAGMA table_info(skill_bundle)").all().map(row => row.name)).not.toContain("source_kind"); raw.close();
  const store = openStore(file); expect(store.handle.prepare("SELECT pinned_commit FROM skill_bundle").get()?.["pinned_commit"]).toBe("a".repeat(40)); store.close();
});
test("an unknown previous shape refuses without guessing or discarding rows", () => {
  const file = oldFile(), raw = new DatabaseSync(file); raw.exec("ALTER TABLE skill_bundle ADD COLUMN unexpected TEXT"); raw.close();
  expect(() => openStore(file)).toThrow(/skill_bundle.*unknown shape/);
  const kept = new DatabaseSync(file); expect(kept.prepare("SELECT COUNT(*) AS n FROM skill_bundle").get()?.n).toBe(1); kept.close();
});
