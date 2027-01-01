/**
 * Schema v227 migration test: passkey_challenges.kind gains 'flow' (workflow decisions from a paired iPhone).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { BASELINE_SCHEMA_VERSION, BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { openStore, readSchemaVersion, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, type Database } from "./store.js";
import { passkeyFlowVerbShapeProblem } from "./flow-passkey-schema.js";
import { passkeyUpdateVerbShapeProblem, V229_PASSKEY_CHALLENGES_KIND_CHECK, V215_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";
import { phoneApprovalsShapeProblem } from "./phone-approvals-schema.js";
import { v226Schema, V226_SHAPE_SHA256 } from "../test/schema-history.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string) => Database };

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const T0 = "2026-12-13T09:00:00.000Z";
const LATER = "2026-12-13T09:05:00.000Z";

/** A v226 database with an unexpired approve challenge waiting. */
function makeV226Db(): string {
  const dir = mkdtempSync(join(tmpdir(), "so-v227-mig-"));
  dirs.push(dir);
  const file = join(dir, "flows.db");
  const db = new DatabaseSync(file);
  db.exec(v226Schema());
  expect(schemaShape(db)).toBe(V226_SHAPE_SHA256);
  db.prepare("INSERT INTO schema_version (version) VALUES (226)").run();
  db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
    .run(randomUUID(), randomBytes(16).toString("hex"), T0);
  db.prepare("INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES ('c-approve', 'approve', 'w', 'alex', 'd1', 'g', '{}', ?)").run(LATER);
  expect(() => db.prepare("INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES ('c-flow', 'flow', 'w', 'alex', 'd1', 'g', '{}', ?)").run(LATER)).toThrow();
  db.close();
  return file;
}

describe("schema v227 (flow passkey challenges)", () => {
  test("upgrades v226 to v227: the kind CHECK adds 'flow', rows stay, the shape is the baseline's, update-safe and idempotent", () => {
    expect(SCHEMA_VERSION).toBe(243);
    expect(BASELINE_SCHEMA_VERSION).toBe(243);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(227);
    expect(updateSafeSchema(226)).toBe(true);

    const file = makeV226Db();
    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps.slice(-15)).toEqual(["passkey-flow-verb", "list-preference", "phone-terminal", "agent-now", "ledger-run-index", "lead-thread-summary", "web-login-passkeys", "lead-work", "phase-effort", "turbo", "lead-pages", "gemini-memory-sessions", "crew-chat", "task-chat-indexes", "lead-profile"]);
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: 243 });
      expect(passkeyFlowVerbShapeProblem(store.handle)).toBeNull();
      // The earlier widenings' checks still read a v227 table as theirs.
      expect(passkeyUpdateVerbShapeProblem(store.handle)).toBeNull();
      expect(phoneApprovalsShapeProblem(store.handle)).toBeNull();
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      const sql = String(store.handle.prepare("SELECT sql FROM sqlite_master WHERE name = 'passkey_challenges'").get()?.["sql"]);
      expect(sql).toContain(V229_PASSKEY_CHALLENGES_KIND_CHECK);
      expect(sql).not.toContain(V215_PASSKEY_CHALLENGES_KIND_CHECK);
      expect(store.handle.prepare("SELECT challenge, kind FROM passkey_challenges").all()).toEqual([{ challenge: "c-approve", kind: "approve" }]);
      store.handle.prepare("INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES ('c-flow', 'flow', 'w', 'alex', 'd1', 'g', '{}', ?)").run(LATER);
      expect(() => store.handle.prepare("INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at) VALUES ('c-bad', 'flows', 'w', 'alex', 'd1', 'g', '{}', ?)").run(LATER)).toThrow();
      expect(store.handle.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally {
      store.close();
    }
    const again: string[] = [];
    openStore(file, { migrationStep: step => again.push(step) }).close();
    expect(again).toEqual([]);
  });
});
