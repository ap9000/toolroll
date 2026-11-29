/** v189 (ADR 0006): lead_queue.origin and companion_chat_origin — made by the versioned migration, every saved queue row a
 * console send, interruptions rolled back whole, a damaged shape refused, and the provenance wiped on restore. */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, V189_STEPS } from "./store.js";
import { V189_TABLES } from "./companion/schema.js";
import { retireCompanionOnRestore } from "./companion/store.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const T0 = new Date("2026-11-28T00:00:00.000Z");
const fileIn = (name: string) => { const dir = mkdtempSync(join(tmpdir(), "toolroll-v189-")); dirs.push(dir); return join(dir, name); };
const columns = (db: DatabaseSync, table: string) => db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row["name"]));
const tables = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row["name"]));

/** A v188 file: lead_queue as it was (no origin), no companion_chat_origin, one console message waiting. */
function v188File(): string {
  const file = fileIn("v188.db");
  const made = openStore(file);
  made.saveApprover("alex", "hash-a", T0);
  const generation = made.accountOf("alex")!.generation;
  const session = made.mintLeadSession({ approver: "alex", approverGeneration: generation, credentialKey: "k", ceilingMicrousd: 0, ceilingDigest: "c", termsDigest: "t" }, T0);
  const thread = made.openLeadThread("alex", "c", T0).thread.id;
  const message = made.appendLeadMessage({ thread, turn: null, role: "operator", text: "waiting", pending: true }, T0);
  made.handle.prepare(`INSERT INTO lead_queue (message, thread, approver, approver_generation, session, ceiling_digest, request_id, payload_hash, status, created_at)
    VALUES (?, ?, 'alex', ?, ?, 'c', ?, 'h', 'queued', ?)`).run(message, thread, generation, session, "r".repeat(32), T0.toISOString());
  made.close();
  const raw = new DatabaseSync(file);
  raw.exec("DROP TABLE companion_chat_origin");
  raw.exec("ALTER TABLE lead_queue DROP COLUMN origin");
  raw.exec("UPDATE schema_version SET version = 188");
  raw.close();
  return file;
}

describe("v189: phone chat origins", () => {
  test("a fresh database has the origin column and table, and the step is update-safe", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(189);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(189);
    expect(updateSafeSchema(188)).toBe(true);
    expect(V189_STEPS).toEqual(["companion-chat-origin"]);
    const file = fileIn("fresh.db");
    openStore(file).close();
    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      expect(columns(raw, "lead_queue")).toContain("origin");
      expect(tables(raw)).toEqual(expect.arrayContaining([...V189_TABLES]));
      expect(() => raw.prepare("SELECT 1").get()).not.toThrow();
    } finally { raw.close(); }
  });

  test("an upgrade from v188 keeps every saved queue row a console send and the history whole; an interruption rolls back", () => {
    const file = v188File();
    const raw = new DatabaseSync(file);
    const before = historySnapshot(raw);
    raw.close();
    expect(() => openStore(file, { migrationStep: step => { if (step === "companion-chat-origin") throw new Error("crash-v189"); } })).toThrow(/crash-v189/);
    const half = new DatabaseSync(file, { readOnly: true });
    try {
      expect(columns(half, "lead_queue")).not.toContain("origin");
      expect(tables(half)).not.toContain("companion_chat_origin");
    } finally { half.close(); }
    const upgraded = openStore(file);
    try {
      expect(upgraded.handle.prepare("SELECT version FROM schema_version").get()?.["version"]).toBe(SCHEMA_VERSION);
      expect(upgraded.handle.prepare("SELECT origin FROM lead_queue").all()).toEqual([{ origin: "console" }]);
      // The column refuses anything but its two origins.
      expect(() => upgraded.handle.prepare("UPDATE lead_queue SET origin = 'telegram'").run()).toThrow(/CHECK constraint/);
    } finally { upgraded.close(); }
    const after = new DatabaseSync(file, { readOnly: true });
    try { expect(changedHistory(after, before)).toEqual([]); } finally { after.close(); }
  });

  test("a damaged shape refuses to open, by name", () => {
    const file = fileIn("damaged.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("ALTER TABLE companion_chat_origin ADD COLUMN surprise TEXT");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the phone chat table companion_chat_origin has an unknown shape/);
  });

  test("an origin table without its receipt uniqueness refuses to open, even with the right columns", () => {
    const file = fileIn("no-unique.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    const columns = "message INTEGER PRIMARY KEY, device_id TEXT NOT NULL, account TEXT NOT NULL, account_generation INTEGER NOT NULL, workspace_id TEXT NOT NULL, recovery_generation TEXT NOT NULL, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, session INTEGER NOT NULL, thread INTEGER NOT NULL, thread_key TEXT NOT NULL, created_at TEXT NOT NULL";
    raw.exec(`DROP TABLE companion_chat_origin; CREATE TABLE companion_chat_origin (${columns})`);
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the phone chat table companion_chat_origin has lost its receipt uniqueness/);
    // A unique index on other columns (or the right ones in another order) is not the receipt's.
    const again = new DatabaseSync(file);
    again.exec("CREATE UNIQUE INDEX wrong_order ON companion_chat_origin (idempotency_key, device_id)");
    again.close();
    expect(() => openStore(file)).toThrow(/lost its receipt uniqueness/);
  });

  test("a restore wipes the phone chat origins with the rest of the companion's records (ADR 0001)", () => {
    const store = openStore(":memory:");
    try {
      store.handle.prepare(`INSERT INTO companion_chat_origin (message, device_id, account, account_generation, workspace_id, recovery_generation, idempotency_key, request_hash, session, thread, thread_key, created_at)
        VALUES (1, 'dev', 'alex', 1, 'w', 'g', 'k', 'h', 1, 1, 'lead', ?)`).run(T0.toISOString());
      retireCompanionOnRestore(store.handle);
      expect(store.handle.prepare("SELECT count(*) AS n FROM companion_chat_origin").get()?.["n"]).toBe(0);
    } finally { store.close(); }
  });
});
