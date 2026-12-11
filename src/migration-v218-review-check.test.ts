/**
 * Schema v218 migration test: `project_review_check` (Slice 4, plan-v2 §2.3).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, type Database } from "./store.js";
import { projectReviewCheckShapeProblem } from "./review-check-schema.js";
import { v215Schema } from "../test/schema-history.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Database };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeV215Db(): string {
  const dir = mkdtempSync(join(tmpdir(), "so-v218-mig-"));
  dirs.push(dir);
  const file = join(dir, "orders.db");
  const db = new DatabaseSync(file);
  db.exec(v215Schema());
  db.prepare("INSERT INTO schema_version (version) VALUES (215)").run();
  db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
    .run(randomUUID(), randomBytes(16).toString("hex"), "2026-12-10T00:00:00.000Z");
  db.close();
  return file;
}

describe("schema v218 (project_review_check)", () => {
  test("upgrades v215 to v218 cleanly, matches baseline shape, is idempotent, and is update-safe", () => {
    expect(SCHEMA_VERSION).toBe(218);
    expect(BASELINE_SCHEMA_VERSION).toBe(218);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(216);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(217);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(218);

    const file = makeV215Db();
    const store = openStore(file);
    try {
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: 218 });
      expect(projectReviewCheckShapeProblem(store.handle)).toBeNull();
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);

      // Verify CHECK constraints: shell vs files, purpose = 'review-only', partial unique live index.
      const now = "2026-12-10T20:00:00.000Z";
      store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'quick', 'shell', 'npm test', NULL, '[]', '[]', 0, 'none', 60000, 'review-only', 'abc', 'alex', ?)`).run(now);
      // Duplicate live (repo, command_id) refused:
      expect(() => store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'quick', 'shell', 'npm test', NULL, '[]', '[]', 0, 'none', 60000, 'review-only', 'def', 'alex', ?)`).run(now)).toThrow();
      // Wrong purpose refused:
      expect(() => store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'bad', 'shell', 'npm test', NULL, '[]', '[]', 0, 'none', 60000, 'build', 'ghi', 'alex', ?)`).run(now)).toThrow();
      // Mixed kind (shell + binary) refused:
      expect(() => store.handle.prepare(`INSERT INTO project_review_check (
        repo, command_id, kind, command, binary, base_args_json, target_globs, max_files, setup_policy, timeout_ms, purpose, digest, approved_by, approved_at
      ) VALUES ('/repo', 'mix', 'shell', 'npm test', 'vitest', '[]', '[]', 0, 'none', 60000, 'review-only', 'jkl', 'alex', ?)`).run(now)).toThrow();
    } finally {
      store.close();
    }

    // Reopening is idempotent.
    const reopened = openStore(file);
    try {
      expect(readSchemaVersion(reopened.handle)).toEqual({ ok: true, version: 218 });
      expect(projectReviewCheckShapeProblem(reopened.handle)).toBeNull();
    } finally {
      reopened.close();
    }
  });
});
