/** v190: query indexes (flow_trigger_event task, unsettled Telegram receipts) and two duplicate indexes dropped
 * (query-index-schema.ts; DB phase 1, P6). Isolated fixtures only. */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, V190_STEPS } from "./store.js";
import { V190_DROPPED_INDEXES, V190_INDEXES } from "./query-index-schema.js";
import { TELEGRAM_UNSETTLED } from "./chat-messages.js";
import { changedHistory, historySnapshot } from "./toolroll-update.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const T0 = new Date("2026-11-29T00:00:00.000Z");
function databaseFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "toolroll-v190-"));
  dirs.push(dir);
  return join(dir, name);
}
function indexNames(file: string): string[] {
  const raw = new DatabaseSync(file, { readOnly: true });
  try { return raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name").all().map(row => String(row["name"])); }
  finally { raw.close(); }
}
const added = V190_INDEXES.map(([name]) => name);
/** What a v189 file held: the duplicates, not the new indexes. */
const PRE_V190_INDEXES = "CREATE INDEX claim_by_task ON claim (task_ref, lease_generation DESC); CREATE INDEX idx_direct_chat_ship_thread ON direct_chat_ship(thread_id, seq DESC);";

describe("v190: query indexes", () => {
  test("a new file has the added indexes and not the duplicates; the step is classed update-safe", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(190);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(190);
    expect(updateSafeSchema(189)).toBe(true);
    expect(V190_STEPS).toEqual(["query-indexes"]);
    const file = databaseFile("fresh.db");
    openStore(file).close();
    const names = indexNames(file);
    for (const name of added) expect(names).toContain(name);
    for (const name of V190_DROPPED_INDEXES) expect(names).not.toContain(name);
  });

  test("upgrades a v189 file without changing history, and an interrupted step rolls back whole", () => {
    const file = databaseFile("v189.db");
    const made = openStore(file);
    made.saveApprover("alex", "hash-a", T0);
    made.createTask({ id: "t1", title: "kept" }, T0);
    made.close();
    const raw = new DatabaseSync(file);
    for (const name of added) raw.exec(`DROP INDEX ${name}`);
    raw.exec(PRE_V190_INDEXES);
    raw.exec("UPDATE schema_version SET version = 189");
    const before = historySnapshot(raw);
    raw.close();

    expect(() => openStore(file, { migrationStep: step => { if (step === "query-indexes") throw new Error("crash-v190"); } })).toThrow(/crash-v190/);
    let names = indexNames(file);
    for (const name of added) expect(names).not.toContain(name);
    for (const name of V190_DROPPED_INDEXES) expect(names).toContain(name);

    const upgraded = openStore(file);
    try {
      expect(upgraded.handle.prepare("SELECT version FROM schema_version").get()?.["version"]).toBe(SCHEMA_VERSION);
      expect(upgraded.lookupRef("t1")).not.toBeNull();
    } finally { upgraded.close(); }
    names = indexNames(file);
    for (const name of added) expect(names).toContain(name);
    for (const name of V190_DROPPED_INDEXES) expect(names).not.toContain(name);
    const after = new DatabaseSync(file, { readOnly: true });
    try { expect(changedHistory(after, before)).toEqual([]); } finally { after.close(); }
  });

  test.each([
    ["an added index missing", "DROP INDEX flow_trigger_event_task", /the query index flow_trigger_event_task is missing/],
    ["an added index in another shape", "DROP INDEX notification_delivery_unsettled; CREATE INDEX notification_delivery_unsettled ON notification_delivery (destination)", /the query index notification_delivery_unsettled has an unknown shape/],
    ["a dropped duplicate back", "CREATE INDEX claim_by_task ON claim (task_ref, lease_generation DESC)", /the duplicate index claim_by_task is still here/],
  ])("a current file with %s refuses to open", (_what, damage, refusal) => {
    const file = databaseFile("damaged.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec(damage);
    raw.close();
    expect(() => openStore(file)).toThrow(refusal);
  });

  test("the planner uses each index where it was added, and the claim lookups use the UNIQUE index that replaced claim_by_task", () => {
    const store = openStore(":memory:");
    try {
      const plan = (sql: string) => store.handle.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(row => String(row["detail"])).join("\n");
      // approval-authority.ts automationSql, per family in the work projection.
      expect(plan("SELECT EXISTS (SELECT 1 FROM flow_trigger_event fe WHERE fe.task = ?)")).toMatch(/SEARCH fe USING (?:COVERING )?INDEX flow_trigger_event_task \(task=\?\)/);
      // chat-messages.ts: one destination's unsettled receipts.
      expect(plan(`SELECT d.notification FROM notification_delivery d WHERE d.destination = ? AND ${TELEGRAM_UNSETTLED}`)).toMatch(/SEARCH d USING INDEX notification_delivery_unsettled \(destination=\?\)/);
      // lead-status.ts: the newest claim of a task, and whether it is live.
      const claims = plan(`SELECT 1 AS hit FROM claim WHERE task_ref = ? AND released_at IS NULL AND expires_at > ?
        AND lease_generation = (SELECT MAX(newest.lease_generation) FROM claim AS newest WHERE newest.task_ref = ?) LIMIT 1`);
      expect(claims).toMatch(/SEARCH newest USING COVERING INDEX sqlite_autoindex_claim_2 \(task_ref=\?\)/);
      expect(claims).not.toMatch(/SCAN claim|SCAN newest/);
    } finally { store.close(); }
  });
});
