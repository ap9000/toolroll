import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PACKAGE_VERSION } from "./version.js";

/**
 * The structural shape checks a current-version open runs, remembered (DB phase 1, P8).
 *
 * Opening a database at this build's version runs about thirty checks that its tables, columns, indexes and triggers
 * are exactly this build's (store.ts initializeStore): about 23 ms on an owner-size file, paid by every CLI command.
 * Each of them reads only the schema, so their verdict is a function of two things: the code that checks and the
 * schema it reads. This keeps that verdict, keyed by both:
 * - the build: this package's version, the schema version it speaks, and the identity of the store module on disk
 *   (a rebuild or reinstall rewrites it);
 * - the schema: the file's identity (device and inode), SQLite's schema cookie (PRAGMA schema_version, which any DDL
 *   moves) and a digest of every catalog row itself (type, name, table and DDL), so even an edit that did not move
 *   the cookie reads as a different schema.
 *
 * Only structural checks are skipped on a hit. Checks that read rows (the version row, the workspace identity row)
 * run on every open: DML can change those without touching the schema (Codex review 15).
 *
 * The verdicts live in one small file in the database's folder (`.toolroll-shape-checks`): for each database file
 * there (by name, at most MAX_ENTRIES, newest kept) the key of the last schema that passed. One file per folder, so a
 * temporary copy opened beside the database (a restore's probe) leaves no file of its own behind. Anything unreadable,
 * oversized or different is a miss, and a miss runs every check as before; two processes recording at once can only
 * lose an entry (a miss). A forged entry gains nothing: it can only name a schema digest, and a schema the checks would
 * refuse has to be written into the database first. A copy of a database (a backup being restored, wherever it sits)
 * is a new file with its own inode, and is checked in full.
 */
const FORMAT = "toolroll-shape-checks/1";
const MAX_BYTES = 8 * 1024;
const MAX_ENTRIES = 8;

/** The folder's verdict file for `databaseFile`. */
export const shapeCheckedFile = (databaseFile: string): string => join(dirname(databaseFile), ".toolroll-shape-checks");

let build: string | null = null;
/** This build's identity, once per process: version, schema version, and the store module's own file identity. */
function buildIdentity(schemaVersion: number): string {
  if (build !== null) return build;
  let module = "unknown";
  try {
    const self = fileURLToPath(import.meta.url);
    const store = self.replace(/shape-check-cache\.(m?[jt]s)$/, "store.$1");
    const s = statSync(store);
    module = `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
  } catch { /* unknown: still keyed by version and schema version */ }
  return build = `${PACKAGE_VERSION}|v${schemaVersion}|${module}`;
}

type Db = { prepare(sql: string): { get(...params: unknown[]): Record<string, unknown> | undefined; all(...params: unknown[]): Record<string, unknown>[] } };

/** The key for this build and this database's schema right now; null for a database with no file. */
export function shapeKey(db: Db, databaseFile: string, schemaVersion: number): string | null {
  if (databaseFile === "" || databaseFile === ":memory:" || databaseFile.startsWith("file:")) return null;
  let file;
  try { file = statSync(databaseFile); } catch { return null; }
  const cookie = db.prepare("PRAGMA schema_version").get()?.["schema_version"];
  const catalog = createHash("sha256");
  for (const row of db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all()) {
    catalog.update(JSON.stringify([row["type"], row["name"], row["tbl_name"], row["sql"]])).update("\n");
  }
  return createHash("sha256").update(JSON.stringify([FORMAT, buildIdentity(schemaVersion), String(cookie), String(file.dev), String(file.ino), catalog.digest("hex")])).digest("hex");
}

type Saved = { format: string; entries: [string, string][] };
function readSaved(databaseFile: string): [string, string][] {
  let fd: number | null = null;
  try {
    fd = openSync(shapeCheckedFile(databaseFile), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > MAX_BYTES) return [];
    const buffer = Buffer.alloc(MAX_BYTES);
    const read = readSync(fd, buffer, 0, MAX_BYTES, 0);
    const saved = JSON.parse(buffer.subarray(0, read).toString("utf8")) as Partial<Saved>;
    if (saved.format !== FORMAT || !Array.isArray(saved.entries)) return [];
    return saved.entries.filter((one): one is [string, string] => Array.isArray(one) && one.length === 2 && typeof one[0] === "string" && typeof one[1] === "string").slice(-MAX_ENTRIES);
  } catch {
    return [];
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* read only */ }
  }
}

/** Whether this exact key already passed every structural check. */
export function shapeAlreadyChecked(databaseFile: string, key: string): boolean {
  const name = basename(databaseFile);
  return readSaved(databaseFile).some(([file, saved]) => file === name && saved === key);
}

/** Remember that `key` passed. Best effort: a folder that refuses the write only means the next open checks again. */
export function recordShapeChecked(databaseFile: string, key: string): void {
  const name = basename(databaseFile), target = shapeCheckedFile(databaseFile);
  const partial = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const entries = [...readSaved(databaseFile).filter(([file]) => file !== name), [name, key] as [string, string]].slice(-MAX_ENTRIES);
  try {
    writeFileSync(partial, JSON.stringify({ format: FORMAT, entries } satisfies Saved), { mode: 0o600, flag: "wx" });
    renameSync(partial, target);
  } catch {
    try { rmSync(partial, { force: true }); } catch { /* nothing kept */ }
  }
}

/** TESTS ONLY: stand in for another build (null: this one again). */
export function useBuildIdentityForTests(identity: string | null): void { build = identity; }
