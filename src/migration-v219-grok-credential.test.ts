import { afterEach, describe, expect, test } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, V219_STEPS } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { adoptGrokCredential, V218_CREDENTIAL_KIND_CHECK, V219_CREDENTIAL_KIND_CHECK } from "./grok-credential-schema.js";
import { v218Schema, V218_SHAPE_SHA256 } from "../test/schema-history.js";

const NOW = new Date("2026-12-10T10:00:00.000Z");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const dir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "so-v219-"));
  dirs.push(d);
  return d;
};

describe("v219 migration: credential.kind includes 'grok'", () => {
  test("upgrades a v218 database cleanly, preserving existing credentials and admitting 'grok'", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(219);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(219);
    expect([...V219_STEPS]).toEqual(["grok-credential"]);

    const file = join(dir(), "v218.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v218Schema());
      raw.prepare("INSERT INTO schema_version (version) VALUES (?)").run(218);
      raw.prepare(
        "INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)",
      ).run(randomUUID(), randomBytes(16).toString("hex"), NOW.toISOString());
      expect(schemaShape(raw)).toBe(V218_SHAPE_SHA256);

      // Seed an approver plus existing person and lead credentials to prove migration preserves them.
      raw.prepare(
        "INSERT INTO approver (name, credential_hash, added_at, role, generation) VALUES ('alex', 'hash-alex', ?, 'approver', 1)",
      ).run(NOW.toISOString());
      raw.prepare(
        "INSERT INTO credential (id, kind, public_id, account, name, secret_hash, access, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("tk_existing_person", "person", "tk_existing_person", "alex", "laptop", "h-person", "act", NOW.toISOString(), "alex");
      raw.prepare(
        "INSERT INTO credential (id, kind, public_id, account, name, secret_hash, access, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("ld_existing_lead", "lead", "ld_existing_lead", "alex", "lead", "h-lead", "act", NOW.toISOString(), "alex");

      // Pre-migration database rejects kind = 'grok'.
      expect(() =>
        raw.prepare(
          "INSERT INTO credential (id, kind, public_id, account, name, secret_hash, access, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run("gb_pre_migration", "grok", "gb_pre_migration", "alex", "Grok Bot", "h-grok", "act", NOW.toISOString(), "alex"),
      ).toThrow();
    } finally {
      raw.close();
    }

    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps[0]).toBe("epoch");
      expect(steps).toContain("grok-credential");
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);

      const sql = String(
        store.handle.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'credential'").get()?.["sql"],
      );
      expect(sql).toContain(V219_CREDENTIAL_KIND_CHECK);
      expect(sql).not.toContain(V218_CREDENTIAL_KIND_CHECK);

      const preserved = store.handle.prepare("SELECT id, kind, account FROM credential ORDER BY id").all();
      expect(preserved).toEqual([
        { id: "ld_existing_lead", kind: "lead", account: "alex" },
        { id: "tk_existing_person", kind: "person", account: "alex" },
      ]);

      const minted = store.mintGrokCredential("alex", "alex", NOW);
      expect(minted.token.startsWith("gb_")).toBe(true);
      expect(store.grokFor(minted.token)?.owner).toBe("alex");
      expect(store.revokeGrokCredentials("alex", "alex", NOW)).toBe(1);
      expect(store.grokFor(minted.token)).toBeNull();

      expect(store.handle.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      store.close();
    }

    // Reopening an already-migrated database runs zero migration steps.
    const secondSteps: string[] = [];
    const reopened = openStore(file, { migrationStep: step => secondSteps.push(step) });
    try {
      expect(secondSteps).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  test("refuses to widen an unexpected credential table shape", () => {
    const raw = new DatabaseSync(":memory:");
    try {
      raw.exec("CREATE TABLE credential (id TEXT PRIMARY KEY, kind TEXT CHECK (kind IN ('custom')))");
      expect(() => adoptGrokCredential(raw)).toThrow(/unknown shape/i);
    } finally {
      raw.close();
    }
  });
});
