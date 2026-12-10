/**
 * v212: Review-loop Slice 1 unified findings model (plan-v2 §2.1).
 * - Fresh DB opens at v212 with zero migrations.
 * - v210 and v206 migrate in place, preserving all rows and `severity IS NULL` person/lead/check findings,
 *   populating `review_pass` (with `reviewed_head` and `scope_digest`) and `finding_occurrence`, stamping
 *   `tier` and fail-closed `invariant_class = 'trust-boundary'` on pre-existing `build-review` findings,
 *   matching `BASELINE_SHAPE_SHA256` identically, and passing `toolroll-update.ts` `changedHistory` rehearsal.
 * - Crash rollback in `review-loop-v1` rolls back atomically and resumes cleanly.
 * - Unknown existing table or index shapes are refused.
 */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";
import { V206_SHAPE_SHA256, v206Schema, V210_SHAPE_SHA256, v210Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "review-loop-v212-")); dirs.push(dir); return dir; };

function seededV210File(): string {
  const file = join(scratch(), "orders-v210.db"), raw = new DatabaseSync(file);
  raw.exec(v210Schema());
  expect(schemaShape(raw as never)).toBe(V210_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (210)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), "2026-12-09T00:00:00.000Z");
  raw.exec("INSERT INTO direct_chat_pi_import (outcome, file_sha256, threads, at) VALUES ('created', NULL, 0, '2026-12-09T00:00:00.000Z')");
  raw.exec("INSERT INTO task (id, title, state, created_at, updated_at) VALUES ('t-v210', 'Keep across v212', 'done', '2026-12-09T00:00:00.000Z', '2026-12-09T00:00:00.000Z')");
  raw.exec("INSERT INTO task_ref (id, backend, external_id, repo) VALUES (1, 'built-in', 't-v210', '/tmp/r')");
  raw.exec(`INSERT INTO run (id, task_ref, lease_id, runner, branch, worktree, role, provider, model, scope_digest, base_revision, head_revision, outcome, committed, started_at, finished_at)
    VALUES (10, 1, 'lease-1', 'worker-1', 'feat/x', '/tmp/wt', 'builder', 'claude', 'sonnet', 'scope-v210', '${"a".repeat(40)}', '${"b".repeat(40)}', 'built', 1, '2026-12-09T00:00:00.000Z', '2026-12-09T00:01:00.000Z')`);
  raw.exec(`INSERT INTO build_review (run, task_id, repo, state, findings_json, queued_at, finished_at)
    VALUES (10, 't-v210', '/tmp/r', 'reviewed', '{"version":1,"findings":[{"severity":"HIGH","file":"src/a.ts","line":5,"scenario":"Auth bypass"}]}', '2026-12-09T00:01:00.000Z', '2026-12-09T00:02:00.000Z')`);
  raw.exec(`INSERT INTO finding (family_root, task_id, repo, source, source_key, source_run, severity, file, line, summary, action, revision, state, rounds, sent_by, sent_at)
    VALUES ('t-v210', 't-v210', '/tmp/r', 'person', NULL, NULL, NULL, 'src/a.ts', 12, 'Person note with NULL severity', 'Fix it', '${"b".repeat(40)}', 'open', 1, 'alex', '2026-12-09T00:02:00.000Z')`);
  raw.exec(`INSERT INTO finding (family_root, task_id, repo, source, source_key, source_run, severity, file, line, summary, action, revision, state, rounds, sent_by, sent_at)
    VALUES ('t-v210', 't-v210', '/tmp/r', 'build-review', 'build-review:10:0', 10, 'HIGH', 'src/a.ts', 5, 'Auth bypass', 'Fix it', '${"b".repeat(40)}', 'open', 1, 'automatic review', '2026-12-09T00:02:00.000Z')`);
  raw.close();
  return file;
}

test("v212 is update-safe, and a fresh file opens at SCHEMA_VERSION with zero migration steps", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(212);
  expect(UPDATE_SAFE_MIGRATIONS).toContain(212);
  expect(updateSafeSchema(210)).toBe(true);
  expect(updateSafeSchema(206)).toBe(true);
  const steps: string[] = [];
  const store = openStore(join(scratch(), "fresh.db"), { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toEqual([]);
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM review_pass").get()?.["n"]).toBe(0);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM finding_event").get()?.["n"]).toBe(0);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM finding_occurrence").get()?.["n"]).toBe(0);
    expect(store.handle.prepare("SELECT COUNT(*) AS n FROM review_check_receipt").get()?.["n"]).toBe(0);
  } finally { store.close(); }
});

test("v210 migrates to v212 preserving history, severity IS NULL rows, review_pass & occurrence backfill, and update rehearsal", () => {
  const file = seededV210File();
  const beforeDb = new DatabaseSync(file, { readOnly: true });
  const beforeHistory = historySnapshot(beforeDb);
  beforeDb.close();

  const steps: string[] = [];
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toContain("review-loop-v1");
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(changedHistory(store.handle as unknown as DatabaseSync, beforeHistory)).toEqual([]);
    expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);

    const pass = store.handle.prepare("SELECT source_run, pass_kind, pass_mode, state, reviewed_head, scope_digest FROM review_pass WHERE source_run = 10").get();
    expect(pass).toEqual({ source_run: 10, pass_kind: "primary", pass_mode: "full", state: "reviewed", reviewed_head: "b".repeat(40), scope_digest: "scope-v210" });

    const personFinding = store.handle.prepare("SELECT source, severity, tier, invariant_class FROM finding WHERE source = 'person'").get();
    expect(personFinding).toEqual({ source: "person", severity: null, tier: null, invariant_class: null });

    const reviewFinding = store.handle.prepare("SELECT id, source, severity, tier, invariant_class FROM finding WHERE source = 'build-review'").get();
    expect(reviewFinding).toMatchObject({ source: "build-review", severity: "HIGH", tier: "blocker", invariant_class: "trust-boundary" });

    const occurrence = store.handle.prepare("SELECT review_key, finding_id, source_run FROM finding_occurrence WHERE review_key = 'build-review:10:0'").get();
    expect(occurrence).toEqual({ review_key: "build-review:10:0", finding_id: reviewFinding?.["id"], source_run: 10 });
  } finally { store.close(); }

  const again: string[] = [];
  const reopened = openStore(file, { migrationStep: step => again.push(step) });
  try {
    expect(again).toEqual([]);
    expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256);
  } finally { reopened.close(); }
});

test("v206 migrates cleanly to v212 matching BASELINE_SHAPE_SHA256", () => {
  const file = join(scratch(), "orders-v206.db"), raw = new DatabaseSync(file);
  raw.exec(v206Schema());
  expect(schemaShape(raw as never)).toBe(V206_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (206)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), "2026-12-08T00:00:00.000Z");
  raw.close();

  const store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }
});

test("a crash in review-loop-v1 rolls back atomically; reopening resumes cleanly", () => {
  const file = seededV210File();
  expect(() => openStore(file, { migrationStep: step => { if (step === "review-loop-v1") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -210 });
  expect(raw.prepare("SELECT name FROM sqlite_master WHERE name IN ('review_pass','finding_event','finding_occurrence','review_check_receipt')").all()).toEqual([]);
  raw.close();

  const store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
  } finally { store.close(); }
});

test("an unknown pre-existing review_pass or finding_occurrence table is refused", () => {
  const file1 = seededV210File();
  const raw1 = new DatabaseSync(file1);
  raw1.exec("CREATE TABLE review_pass (id INTEGER PRIMARY KEY, strange TEXT)");
  raw1.close();
  expect(() => openStore(file1)).toThrow(/review_pass.*unknown shape/);

  const file2 = seededV210File();
  const raw2 = new DatabaseSync(file2);
  raw2.exec("CREATE TABLE finding_occurrence (id INTEGER PRIMARY KEY, strange TEXT)");
  raw2.close();
  expect(() => openStore(file2)).toThrow(/finding_occurrence.*unknown shape/);
});
