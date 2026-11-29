/** A current-version open remembers its structural shape checks (shape-check-cache.ts; DB phase 1, P8): a hit skips
 * only the structural checks, any schema change or another build checks again, and row checks run on every open. */
import { afterEach, describe, expect, test } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, type Database } from "./store.js";
import { shapeCheckedFile, useBuildIdentityForTests } from "./shape-check-cache.js";

const dirs: string[] = [];
afterEach(() => { useBuildIdentityForTests(null); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function databaseFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-shapes-"));
  dirs.push(dir);
  return join(dir, "orders.db");
}
/** Open the file and count the catalog reads the open made (the structural checks are almost all catalog reads). */
function openCounting(file: string): number {
  const { reads, error } = attempt(file);
  if (error !== null) throw error;
  return reads;
}
function attempt(file: string): { reads: number; error: Error | null } {
  let catalogReads = 0;
  const connect = (path: string): Database => {
    const db = new DatabaseSync(path);
    const prepare = db.prepare.bind(db);
    return new Proxy(db, { get: (target, property) => property === "prepare"
      ? (sql: string) => { if (/sqlite_master|PRAGMA table_info|PRAGMA index_/i.test(sql)) catalogReads++; return prepare(sql); }
      : (value => typeof value === "function" ? value.bind(target) : value)(Reflect.get(target, property, target)) }) as unknown as Database;
  };
  try { openStore(file, { connect }).close(); }
  catch (error) { return { reads: catalogReads, error: error as Error }; }
  return { reads: catalogReads, error: null };
}
/** Change the workspace identity row without changing the schema digest or cookie (the guard trigger goes and comes
 * back verbatim, and the cookie is put back). */
function damageIdentityRow(file: string): void {
  const raw = new DatabaseSync(file);
  const cookie = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
  const trigger = String(raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'workspace_identity_immutable'").get()?.["sql"]);
  raw.exec("DROP TRIGGER workspace_identity_immutable");
  raw.exec("UPDATE workspace_identity SET created_at = 'yesterday'");
  raw.exec(trigger);
  raw.exec(`PRAGMA schema_version = ${cookie}`);
  raw.close();
}

describe("remembered shape checks", () => {
  test("the first current open checks and remembers; the next skips only the structural checks", () => {
    const file = databaseFile();
    openStore(file).close(); // created (the upgrade path)
    rmSync(shapeCheckedFile(file), { force: true });
    const checked = openCounting(file);
    expect(existsSync(shapeCheckedFile(file))).toBe(true);
    const remembered = openCounting(file);
    expect(checked).toBeGreaterThan(100);
    expect(remembered).toBeLessThan(10);
  });

  test.each([
    ["a schema change", (file: string) => { const raw = new DatabaseSync(file); raw.exec("ALTER TABLE task ADD COLUMN surprise TEXT"); raw.close(); }],
    ["another build", () => useBuildIdentityForTests("0.0.0-other-build")],
    ["a damaged or foreign note", (file: string) => writeFileSync(shapeCheckedFile(file), "{not json")],
    ["no note", (file: string) => rmSync(shapeCheckedFile(file))],
  ])("%s checks again", (_what, change) => {
    const file = databaseFile();
    openStore(file).close();
    openStore(file).close();
    change(file);
    let checked = 0;
    try { checked = openCounting(file); } catch { checked = Infinity; /* the change itself was refused: it was checked */ }
    expect(checked).toBeGreaterThan(100);
  });

  test("a changed column is refused even though an earlier open of the same file passed", () => {
    const file = databaseFile();
    openStore(file).close();
    openStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("ALTER TABLE account_passkeys ADD COLUMN surprise TEXT");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the passkey approval table account_passkeys has an unknown shape/);
  });

  test("row checks run on every open, remembered or not", () => {
    const file = databaseFile();
    openStore(file).close();
    openStore(file).close();
    damageIdentityRow(file);
    const remembered = attempt(file);
    expect(remembered.error?.message).toMatch(/refusing to open — the workspace identity row has invalid metadata/);
    expect(remembered.reads).toBeLessThan(10);
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE schema_version SET version = 'v189'");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open/);
  });
});
