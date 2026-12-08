/**
 * v207 (Slice 3): Move per-project concurrency into SQLite (`project.concurrency`), strictly additive.
 *
 * Adds `project.concurrency INTEGER CHECK (concurrency IS NULL OR (concurrency >= 1 AND concurrency <= 64))`
 * and trigger `engine_dirty_project_conc_upd` so `toolroll-engine` reloads project concurrency from SQLite
 * via `GateTable::refresh` instead of polling `<stateDir>/project-concurrency.json`.
 *
 * During file-DB migration, any valid entries from `<dirname(file)>/project-concurrency.json` are imported
 * once into `project.concurrency` (only when `concurrency IS NULL`, preserving any SQLite value).
 */
import { lstatSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Database } from "./store.js";

export const V207_STEPS = Object.freeze(["project-concurrency"] as const);

export const V207_PROJECT_CONCURRENCY_COLUMN =
  "concurrency INTEGER CHECK (concurrency IS NULL OR (concurrency >= 1 AND concurrency <= 64))";

export const V207_PROJECT_CONCURRENCY_TRIGGER =
  "CREATE TRIGGER engine_dirty_project_conc_upd AFTER UPDATE OF concurrency ON project BEGIN "
  + "INSERT INTO housekeeping_cursor(key,value,updated_at) SELECT 'engine-dirty:overflow','1',strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) >= 50000 ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(housekeeping_cursor.value AS INTEGER)+1 AS TEXT),updated_at=excluded.updated_at; "
  + "INSERT INTO engine_dirty(kind,key_id,created_at) SELECT 'gate','project',strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) < 50000; "
  + "END";

const canonicalSql = (sql: string): string =>
  sql.replace(/IF NOT EXISTS\s+/gi, "").replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").replace(/;$/, "").trim();

function hasProjectColumn(db: Database, name: string): boolean {
  const rows = db.prepare("PRAGMA table_info(project)").all() as { name?: unknown }[];
  return rows.some(r => String(r.name) === name);
}

/** Whether the database carries v207's exact project.concurrency column + trigger (null = valid). */
export function projectConcurrencyShapeProblem(db: Database): string | null {
  if (!hasProjectColumn(db, "concurrency")) return "the project table is missing concurrency";
  const trig = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'engine_dirty_project_conc_upd'").get();
  if (trig === undefined || trig["sql"] === null) return "the engine_dirty_project_conc_upd trigger is missing";
  if (canonicalSql(String(trig["sql"])) !== canonicalSql(V207_PROJECT_CONCURRENCY_TRIGGER)) {
    return "the engine_dirty_project_conc_upd trigger has an unknown shape";
  }
  return null;
}

/** Import legacy `<stateDir>/project-concurrency.json` into `project.concurrency` (once, idempotently). */
function importLegacyProjectConcurrency(db: Database, file: string): void {
  if (file === ":memory:") return;
  const legacy = join(dirname(file), "project-concurrency.json");
  const entries: [string, number][] = [];
  try {
    const st = lstatSync(legacy, { throwIfNoEntry: false });
    if (st === undefined || !st.isFile() || st.size > 262_144) return;
    const raw: unknown = JSON.parse(readFileSync(legacy, "utf8"));
    const projects = raw !== null && typeof raw === "object" ? (raw as { projects?: unknown }).projects : undefined;
    if (projects === null || typeof projects !== "object") return;
    for (const [repo, val] of Object.entries(projects as Record<string, unknown>)) {
      if (repo !== "" && typeof val === "number" && Number.isInteger(val) && val >= 1 && val <= 64) {
        entries.push([repo, val]);
      }
    }
  } catch {
    return;
  }
  if (entries.length === 0) return;
  // Only update already-recorded project rows so v207 never fabricates saved project history
  // (toolroll-update.ts changedHistory requires project row count and max(rowid) to stay intact).
  const update = db.prepare(
    "UPDATE project SET concurrency = ? WHERE path = ? AND concurrency IS NULL",
  );
  for (const [repo, n] of entries) {
    const res = update.run(n, repo);
    if (Number(res.changes ?? 0) === 0) {
      const trimmed = repo.replace(/\/+$/, "");
      if (trimmed !== "" && trimmed !== repo) {
        update.run(n, trimmed);
      }
    }
  }
}

/** Runs inside openStore's IMMEDIATE migration transaction. Strictly additive and idempotent. */
export function adoptProjectConcurrencySchema(db: Database, file: string): void {
  if (!hasProjectColumn(db, "concurrency")) {
    db.exec(`ALTER TABLE project ADD COLUMN ${V207_PROJECT_CONCURRENCY_COLUMN}`);
  }
  const trig = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'engine_dirty_project_conc_upd'").get();
  if (trig === undefined || canonicalSql(String(trig["sql"] ?? "")) !== canonicalSql(V207_PROJECT_CONCURRENCY_TRIGGER)) {
    db.exec("DROP TRIGGER IF EXISTS engine_dirty_project_conc_upd");
    db.exec(V207_PROJECT_CONCURRENCY_TRIGGER);
  }
  importLegacyProjectConcurrency(db, file);
}
