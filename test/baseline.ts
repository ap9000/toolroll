/**
 * A database file at the current baseline (store-baseline.ts), stamped at `version`.
 * Seeds a fresh workspace_identity row so >= v177 identity invariants hold.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { BASELINE_SCHEMA, BASELINE_SCHEMA_VERSION } from "../src/store-baseline.js";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");

export function baselineFile(file: string, version: number = BASELINE_SCHEMA_VERSION): string {
  const db = new DatabaseSync(file);
  try {
    // One transaction: committing its hundreds of statements one by one waits for the disk each time, seconds a file on a busy machine.
    db.exec("BEGIN");
    db.exec(BASELINE_SCHEMA);
    db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(version);
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)")
      .run(randomUUID(), randomBytes(16).toString("hex"), new Date().toISOString());
    db.exec("COMMIT");
  } finally {
    db.close();
  }
  return file;
}
