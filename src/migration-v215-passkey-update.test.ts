import { afterEach, describe, expect, test } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, V215_STEPS } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { V214_PASSKEY_CHALLENGES_KIND_CHECK, V229_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";
import { v214Schema, V214_SHAPE_SHA256 } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const dir = (): string => { const d = mkdtempSync(join(tmpdir(), "so-v215-")); dirs.push(d); return d; };

describe("v215 migration: passkey_challenges.kind includes 'update'", () => {
  test("upgrades a v214 database cleanly, preserving existing challenges and admitting 'update'", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(215);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(215);
    expect([...V215_STEPS]).toEqual(["passkey-update-verb"]);

    const file = join(dir(), "v214.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v214Schema());
      raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(214);
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-11-29T10:00:00.000Z')").run(randomUUID(), randomBytes(16).toString("hex"));
      expect(schemaShape(raw)).toBe(V214_SHAPE_SHA256);
      raw.prepare(
        "INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("ch-existing", "approve", "w1", "alex", "dev-1", "g1", "{}", "2026-11-29T10:02:00.000Z");
      expect(() => raw.prepare(
        "INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("ch-update-pre", "update", "w1", "alex", "dev-1", "g1", "{}", "2026-11-29T10:02:00.000Z")).toThrow();
    } finally { raw.close(); }

    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps[0]).toBe("epoch");
      expect(steps).toContain("passkey-update-verb");
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      const sql = String(store.handle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'passkey_challenges'").get()?.["sql"]);
      // Upgraded to today's schema: v215's 'update', then v227's 'flow' after it.
      expect(sql).toContain(V229_PASSKEY_CHALLENGES_KIND_CHECK);
      expect(sql).not.toContain(V214_PASSKEY_CHALLENGES_KIND_CHECK);
      expect(store.handle.prepare("SELECT challenge, kind FROM passkey_challenges").all()).toEqual([{ challenge: "ch-existing", kind: "approve" }]);
      expect(() => store.handle.prepare(
        "INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("ch-update-post", "update", "w1", "alex", "dev-1", "g1", "{}", "2026-11-29T10:02:00.000Z")).not.toThrow();
      expect(store.handle.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    } finally { store.close(); }
  });
});
