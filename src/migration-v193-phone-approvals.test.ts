/** v193 (ADR 0005 Gate 2, ADR 0006 Slice 3): the iPhone's approvals, per phone — CHECKs widened in the stored DDL
 * (passkey challenges 'resume' and 'policy'; pause and resume requests 'phone') and phone_approval_policy added, every
 * saved row, rowid and index kept, an interruption rolled back whole, and an unknown shape refused by name. */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, V193_STEPS, type Database } from "./store.js";
import { V193_WIDENED } from "./phone-approvals-schema.js";
import { V215_WIDENED } from "./update-passkey-schema.js";
import { V227_WIDENED } from "./flow-passkey-schema.js";
import { V229_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";
import { V229_TABLES, V229_WIDENED } from "./terminal-schema.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const T0 = new Date("2026-11-29T00:00:00.000Z");
const fileIn = (name: string) => { const dir = mkdtempSync(join(tmpdir(), "toolroll-v193-")); dirs.push(dir); return join(dir, name); };
const [TABLE, BEFORE] = V193_WIDENED[0]!;
const objects = (db: DatabaseSync) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = ? AND type <> 'table' ORDER BY name").all(TABLE);
const insert = (db: Pick<Database, "prepare">, id: string, kind: string) => db.prepare(`INSERT INTO passkey_challenges (challenge, kind, workspace_id, account_name, device_id, recovery_generation, binding_json, expires_at)
  VALUES (?, ?, 'w', 'alex', 'd', 'g', '{}', ?)`).run(id, kind, T0.toISOString());

/** Rewrites a clause in place (the documented procedure v193 itself uses). */
function rewrite(raw: DatabaseSync, from: string, to: string, table: string = TABLE): void {
  const version = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
  (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
  raw.exec("PRAGMA writable_schema = ON");
  raw.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?").run(from, to, table);
  raw.exec(`PRAGMA schema_version = ${version + 1}`);
  raw.exec("PRAGMA writable_schema = OFF");
  (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(true);
}

/** A v192 file: one approve challenge saved, the narrow CHECKs, no policy table. */
function v192File(): string {
  const file = fileIn("v192.db");
  openStore(file).close();
  const raw = new DatabaseSync(file);
  for (const [table, before, after] of V229_WIDENED) rewrite(raw, after, before, table);
  for (const name of Object.keys(V229_TABLES)) raw.exec(`DROP TABLE ${name}`);
  for (const [table, before, after] of V227_WIDENED) rewrite(raw, after, before, table);
  for (const [table, before, after] of V215_WIDENED) rewrite(raw, after, before, table);
  for (const [table, before, after] of V193_WIDENED) rewrite(raw, after, before, table);
  raw.exec("DROP TABLE phone_approval_policy");
  insert(raw, "c-approve", "approve");
  raw.exec("UPDATE schema_version SET version = 192");
  raw.close();
  return file;
}

describe("v193: the iPhone's approvals, per phone", () => {
  test("a fresh database takes a resume challenge, and the step is update-safe", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(193);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(193);
    expect(updateSafeSchema(192)).toBe(true);
    expect(V193_STEPS).toEqual(["phone-approvals"]);
    const store = openStore(fileIn("fresh.db"));
    try {
      expect(() => insert(store.handle, "c-resume", "resume")).not.toThrow();
      expect(() => insert(store.handle, "c-merge", "merge")).toThrow(/CHECK constraint/);
    } finally { store.close(); }
  });

  test("an upgrade from v192 keeps every row and index; an interruption rolls back whole", () => {
    const file = v192File();
    const raw = new DatabaseSync(file);
    const before = historySnapshot(raw);
    const kept = objects(raw);
    expect(() => insert(raw, "c-early", "resume")).toThrow(/CHECK constraint/);
    raw.close();
    expect(() => openStore(file, { migrationStep: step => { if (step === "phone-approvals") throw new Error("crash-v193"); } })).toThrow(/crash-v193/);
    const half = new DatabaseSync(file, { readOnly: true });
    try {
      expect(String(half.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(TABLE)?.["sql"])).toContain(BEFORE);
      expect(half.prepare("SELECT name FROM sqlite_master WHERE name = 'phone_approval_policy'").get()).toBeUndefined();
    } finally { half.close(); }
    openStore(file).close();
    const after = new DatabaseSync(file);
    try {
      expect(changedHistory(after, before)).toEqual([]);
      expect(objects(after)).toEqual(kept);
      expect(after.prepare("SELECT challenge, kind FROM passkey_challenges").all()).toEqual([{ challenge: "c-approve", kind: "approve" }]);
      expect(() => insert(after, "c-resume", "resume")).not.toThrow();
      expect(() => insert(after, "c-policy", "policy")).not.toThrow();
      // No pairing was given a setting by the upgrade: every one keeps the workspace's window.
      expect(after.prepare("SELECT count(*) AS n FROM phone_approval_policy").get()).toEqual({ n: 0 });
      for (const [table, , widened] of V193_WIDENED) {
        const expected = table === TABLE ? V229_PASSKEY_CHALLENGES_KIND_CHECK : widened;
        expect(String(after.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(table)?.["sql"])).toContain(expected);
      }
      expect(after.prepare("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
    } finally { after.close(); }
  });

  test("a shape it doesn't know refuses to open, by name", () => {
    const file = fileIn("damaged.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    rewrite(raw, V229_PASSKEY_CHALLENGES_KIND_CHECK, "kind IN ('register')");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the passkey_challenges table has an unknown shape/);
    const loose = fileIn("loose.db");
    openStore(loose).close();
    const raw2 = new DatabaseSync(loose);
    raw2.exec("DROP TABLE phone_approval_policy; CREATE TABLE phone_approval_policy (device_id TEXT PRIMARY KEY, window_minutes INTEGER NOT NULL, updated_at TEXT NOT NULL, updated_by TEXT NOT NULL, updated_via TEXT NOT NULL)");
    raw2.close();
    expect(() => openStore(loose)).toThrow(/refusing to open — the phone approvals table phone_approval_policy has an unknown shape/);
  });
});
