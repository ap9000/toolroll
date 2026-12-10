/** v214: checkout_cleanup_setting.idle CHECK widens to admit '2d' and low_disk_gb column is added; v213 migrates cleanly preserving rows. */
import { afterEach, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { checkoutIdle, checkoutLowDiskGb, openStore, readSchemaVersion, SCHEMA_VERSION, setCheckoutIdle, setCheckoutLowDiskGb, UPDATE_SAFE_MIGRATIONS, updateSafeSchema } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V213_SHAPE_SHA256, v213Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "storage-policy-v214-")); dirs.push(dir); return dir; };

function oldV213File(): string {
  const file = join(scratch(), "orders.db"), raw = new DatabaseSync(file);
  raw.exec(v213Schema());
  expect(schemaShape(raw as never)).toBe(V213_SHAPE_SHA256);
  raw.exec("INSERT INTO schema_version (version) VALUES (213)");
  raw.prepare("INSERT INTO workspace_identity VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
  raw.exec("INSERT INTO checkout_cleanup_setting (id, cleanup, updated_by, updated_at, idle) VALUES (1, '7d', 'alex', '2026-12-09T00:00:00.000Z', '30d')");
  raw.close();
  return file;
}

test("v214 is update-safe, upgrades v213 preserving saved storage settings, and admits 2d idle + low_disk_gb", () => {
  expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(214);
  expect(UPDATE_SAFE_MIGRATIONS).toContain(214);
  expect(updateSafeSchema(213)).toBe(true);

  const file = oldV213File(), steps: string[] = [];
  const store = openStore(file, { migrationStep: step => steps.push(step) });
  try {
    expect(steps).toContain("storage-policy");
    expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(store.checkoutCleanup()).toBe("7d");
    expect(checkoutIdle(store)).toBe("30d");
    expect(checkoutLowDiskGb(store)).toBe(10);

    const now = new Date("2026-12-10T00:00:00.000Z");
    expect(setCheckoutIdle(store, "2d", "alex", now)).toBe("2d");
    expect(setCheckoutLowDiskGb(store, 20, "alex", now)).toBe(20);
    expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
    expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { store.close(); }

  const again: string[] = [];
  const reopened = openStore(file, { migrationStep: step => again.push(step) });
  try {
    expect(again).toEqual([]);
    expect(checkoutIdle(reopened)).toBe("2d");
    expect(checkoutLowDiskGb(reopened)).toBe(20);
  } finally { reopened.close(); }
});

test("a crash in storage-policy step rolls back atomically; reopening resumes cleanly", () => {
  const file = oldV213File();
  expect(() => openStore(file, { migrationStep: step => { if (step === "storage-policy") throw Error("fixture crash"); } })).toThrow(/fixture crash/);
  const raw = new DatabaseSync(file);
  expect(readSchemaVersion(raw)).toEqual({ ok: true, version: -213 });
  raw.close();
  const store = openStore(file);
  try {
    expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    expect(checkoutIdle(store)).toBe("30d");
  } finally { store.close(); }
});
