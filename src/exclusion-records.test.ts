/** The sign-in helper's own reader: the same folders as the Store, and only from the file the console opened. */
import { copyFileSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { openExclusionRecords } from "./exclusion-records.js";
import { openStore, type Store } from "./store.js";

const now = new Date("2026-01-05T10:00:00Z");
let dir: string, file: string, store: Store;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "exclusion-records-"));
  file = join(dir, "orders.db");
  store = openStore(file);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

test("it reads the same folders as the Store", () => {
  store.handle.prepare("INSERT INTO project (path, name, added_at, last_opened_at) VALUES (?, ?, ?, ?)").run("/work/shop", "shop", now.toISOString(), now.toISOString());
  store.handle.prepare("INSERT INTO worktree (path, repo, branch, created_at) VALUES (?, ?, ?, ?)").run("/work/trees/one", "/work/shop", "one", now.toISOString());
  store.handle.prepare("INSERT INTO task_ref (backend, external_id, repo) VALUES ('built-in', 'one', ?)").run("/work/elsewhere");
  const records = openExclusionRecords(file, store.openedFileIdentity, store.schemaVersion())!;
  try {
    expect(records.databaseFile()).toBe(file);
    expect(records.knownRepos()).toEqual(["/work/elsewhere"]);
    expect(records.knownRepos()).toEqual(store.knownRepos());
    expect(records.listProjects()).toEqual([{ path: "/work/shop" }]);
    expect(records.listWorktrees()).toEqual([{ path: "/work/trees/one" }]);
    expect(store.listProjects()).toMatchObject(records.listProjects());
    expect(store.listWorktrees()).toMatchObject(records.listWorktrees());
  } finally { records.close(); }
});

test("another file, another schema or an unclear version is refused", () => {
  const id = store.openedFileIdentity, schema = store.schemaVersion();
  expect(openExclusionRecords(file, null, schema)).toBeNull();
  expect(openExclusionRecords(file, "1:1", schema)).toBeNull();
  expect(openExclusionRecords(join(dir, "none.db"), id, schema)).toBeNull();
  expect(openExclusionRecords(file, id, schema + 1)).toBeNull();
  const records = openExclusionRecords(file, id, schema)!;
  try {
    expect(records.databaseFileCurrent()).toBe(true);
    copyFileSync(file, join(dir, "other.db"));
    renameSync(join(dir, "other.db"), file);
    expect(records.databaseFileCurrent()).toBe(false);
    expect(openExclusionRecords(file, id, schema)).toBeNull();
  } finally { records.close(); }
});

test("a database part way through an update is refused", () => {
  store.handle.exec("UPDATE schema_version SET version = -230");
  expect(openExclusionRecords(file, store.openedFileIdentity, store.schemaVersion())).toBeNull();
});
