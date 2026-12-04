/** v198: acp_check_request gains nullable repo column, preserving existing rows and resuming atomically. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V197_SHAPE_SHA256, v197Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function oldFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "acp-check-repo-migration-")); dirs.push(dir);
  const file = join(dir, "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v197Schema()); expect(schemaShape(raw as never)).toBe(V197_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (197)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.prepare(`INSERT INTO acp_check_request (provider, runner, model, conformance_version, requested_by, requested_at, expires_at, state)
    VALUES ('antigravity', 'mac', 'gemini-4-neon', 2, 'alex', '2026-12-04T00:00:00.000Z', '2026-12-04T00:30:00.000Z', 'pending')`).run();
  raw.close(); return file;
}

test("v197 migrates to v198 preserving existing acp_check_request rows with repo=null", () => {
  const file = oldFile(), store = openStore(file);
  try {
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.acpCheck(1)).toMatchObject({ provider: "antigravity", runner: "mac", model: "gemini-4-neon", repo: null, state: "pending" });
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }
  const reopened = openStore(file); expect(schemaShape(reopened.handle)).toBe(BASELINE_SHAPE_SHA256); reopened.close();
});

test("a crash in acp-check-repo rolls back atomically and reopening resumes without loss", () => {
  const file = oldFile();
  expect(() => openStore(file, { migrationStep: step => { if (step === "acp-check-repo") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -197 });
  expect(raw.prepare("PRAGMA table_info(acp_check_request)").all().map(row => row.name)).not.toContain("repo");
  raw.close();
  const store = openStore(file);
  expect(store.acpCheck(1)).toMatchObject({ provider: "antigravity", repo: null });
  store.close();
});

test("an unknown acp_check_request shape refuses without discarding rows", () => {
  const file = oldFile(), raw = new DatabaseSync(file);
  raw.exec("ALTER TABLE acp_check_request ADD COLUMN unexpected TEXT");
  raw.close();
  expect(() => openStore(file)).toThrow(/acp_check_request.*unknown shape/);
  const kept = new DatabaseSync(file);
  expect(kept.prepare("SELECT COUNT(*) AS n FROM acp_check_request").get()?.n).toBe(1);
  kept.close();
});
