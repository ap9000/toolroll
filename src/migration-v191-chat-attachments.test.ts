/** v191 (ADR 0006, Slice 2): chat_attachment and companion_upload — made by the versioned migration, no saved row changed,
 * interruptions rolled back whole, a damaged or look-alike shape refused by name, and uploads wiped on restore. */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, V191_STEPS } from "./store.js";
import { V191_TABLES } from "./companion/schema.js";
import { retireCompanionOnRestore } from "./companion/store.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const T0 = new Date("2026-11-29T00:00:00.000Z");
const fileIn = (name: string) => { const dir = mkdtempSync(join(tmpdir(), "toolroll-v191-")); dirs.push(dir); return join(dir, name); };
const tables = (db: DatabaseSync) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => String(row["name"]));

/** A v190 file: one console lead message saved, neither attachment table. */
function v190File(): string {
  const file = fileIn("v190.db");
  const made = openStore(file);
  made.saveApprover("alex", "hash-a", T0);
  const thread = made.openLeadThread("alex", "c", T0).thread.id;
  made.appendLeadMessage({ thread, turn: null, role: "operator", text: "hello" }, T0);
  made.close();
  const raw = new DatabaseSync(file);
  raw.exec("DROP TABLE chat_attachment; DROP TABLE companion_upload;");
  raw.exec("UPDATE schema_version SET version = 190");
  raw.close();
  return file;
}

describe("v191: chat attachments", () => {
  test("a fresh database has both tables, and the step is update-safe", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(191);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(191);
    expect(updateSafeSchema(190)).toBe(true);
    expect(V191_STEPS).toEqual(["chat-attachments"]);
    const file = fileIn("fresh.db");
    openStore(file).close();
    const raw = new DatabaseSync(file, { readOnly: true });
    try { expect(tables(raw)).toEqual(expect.arrayContaining([...V191_TABLES])); } finally { raw.close(); }
  });

  test("an upgrade from v190 keeps the history whole; an interruption rolls back", () => {
    const file = v190File();
    const raw = new DatabaseSync(file);
    const before = historySnapshot(raw);
    raw.close();
    expect(() => openStore(file, { migrationStep: step => { if (step === "chat-attachments") throw new Error("crash-v191"); } })).toThrow(/crash-v191/);
    const half = new DatabaseSync(file, { readOnly: true });
    try {
      expect(tables(half)).not.toContain("chat_attachment");
      expect(tables(half)).not.toContain("companion_upload");
    } finally { half.close(); }
    const upgraded = openStore(file);
    try {
      expect(upgraded.handle.prepare("SELECT version FROM schema_version").get()?.["version"]).toBe(SCHEMA_VERSION);
      expect(upgraded.handle.prepare("SELECT text FROM lead_message").all()).toEqual([{ text: "hello" }]);
      // The checks hold: an attached row names its message; only a phone's row names a device; a page names its PDF.
      const insert = (state: string, message: number | null, origin: string, device: string | null, kind = "image", source: string | null = null, page: number | null = null) =>
        upgraded.handle.prepare(`INSERT INTO chat_attachment (id, account, origin, device_id, kind, source, page, mime, bytes, sha256, filename, state, message, created_at)
          VALUES (lower(hex(randomblob(16))), 'alex', ?, ?, ?, ?, ?, 'image/jpeg', 10, 'h', 'a.jpg', ?, ?, ?)`).run(origin, device, kind, source, page, state, message, T0.toISOString());
      expect(() => insert("attached", null, "phone", "dev")).toThrow(/CHECK constraint/);
      expect(() => insert("ready", 1, "phone", "dev")).toThrow(/CHECK constraint/);
      expect(() => insert("ready", null, "console", "dev")).toThrow(/CHECK constraint/);
      expect(() => insert("ready", null, "phone", null)).toThrow(/CHECK constraint/);
      expect(() => insert("ready", null, "phone", "dev", "page")).toThrow(/CHECK constraint/);
      expect(() => insert("ready", null, "phone", "dev", "page", "pdf-sha", 1)).not.toThrow();
      expect(() => insert("attached", 1, "console", null)).not.toThrow();
    } finally { upgraded.close(); }
    const after = new DatabaseSync(file, { readOnly: true });
    try { expect(changedHistory(after, before)).toEqual([]); } finally { after.close(); }
  });

  test("a damaged shape refuses to open, by name", () => {
    const file = fileIn("damaged.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("ALTER TABLE chat_attachment ADD COLUMN surprise TEXT");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the chat attachment table chat_attachment has an unknown shape/);
  });

  test("a resumed epoch with a look-alike table refuses rather than adopting it", () => {
    const file = v190File();
    const raw = new DatabaseSync(file);
    raw.exec("CREATE TABLE companion_upload (upload_id TEXT PRIMARY KEY, device_id TEXT)");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the chat attachment table companion_upload has an unknown shape/);
  });

  test("an upload table without its uniqueness refuses to open, even with the right columns", () => {
    const file = fileIn("no-unique.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec(`DROP TABLE companion_upload; CREATE TABLE companion_upload (upload_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, account TEXT NOT NULL,
      idempotency_key TEXT NOT NULL, kind TEXT NOT NULL, source TEXT, page INTEGER, mime TEXT NOT NULL, filename TEXT NOT NULL, expected_sha256 TEXT NOT NULL,
      expected_bytes INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, attachment TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL)`);
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the chat attachment table companion_upload has lost its upload uniqueness/);
  });

  test("a restore wipes the iPhone's uploads with the rest of the companion's records (ADR 0001)", () => {
    const store = openStore(":memory:");
    try {
      store.handle.prepare(`INSERT INTO companion_upload (upload_id, device_id, account, idempotency_key, kind, mime, filename, expected_sha256, expected_bytes, state, created_at, expires_at)
        VALUES ('u', 'dev', 'alex', 'k', 'image', 'image/jpeg', 'a.jpg', 'h', 10, 'uploading', ?, ?)`).run(T0.toISOString(), T0.toISOString());
      retireCompanionOnRestore(store.handle);
      expect(store.handle.prepare("SELECT count(*) AS n FROM companion_upload").get()?.["n"]).toBe(0);
    } finally { store.close(); }
  });
});
