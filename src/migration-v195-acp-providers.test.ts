/** v195: the seven provider CHECKs admit Grok, Copilot, Kiro, Amp and Droid. The lists match the code's, an upgrade from a
 * true v194 file keeps every row, rowid, sequence, index and trigger and lands on the baseline's exact shape, an
 * unknown shape is refused with nothing changed, an interrupted step rolls back whole, and the newer agents can be
 * chosen end to end. */
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, readSchemaVersion, SCHEMA_VERSION } from "./store.js";
import { BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { everyAgentShapeProblem } from "./every-agent-schema.js";
import { V195_ACP_PROVIDERS, V195_PROVIDERS, V195_WIDENED } from "./acp-providers-schema.js";
import { PROVIDER_ID_VALUES } from "./contracts/provider.js";
import { ACP_PROVIDER_IDS } from "./acp-agents.js";
import { runOperate } from "./operate.js";
import { V194_SHAPE_SHA256, V195_SHAPE_SHA256, v194Schema, v195Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fileIn = (name: string) => { const dir = mkdtempSync(join(tmpdir(), "toolroll-v195-")); dirs.push(dir); return join(dir, name); };
const T0 = "2026-12-01T00:00:00.000Z";
const NEW_AGENTS = ["grok", "copilot", "kiro", "amp", "droid"] as const;
const TABLES = V195_WIDENED.map(([table]) => table);
/** Every step an upgrade from v194 runs (v196's follow v195's). */
const ALL_STEPS = ["epoch", "chat-attachments", "phone-via", "phone-approvals", "companion-push-tokens", "acp-providers", "direct-chat-spend", "every-agent", "pi-threads", "plugin-bundles", "acp-check-repo", "fast-owner", "limit-samples", "run-crash-recoveries", "engine-base", "engine-triggers", "task-agents", "lead-step", "review-loop-v1", "roadmap", "storage-policy", "passkey-update-verb", "wait-until-landed", "dispatch-skip", "project-review-check", "grok-credential", "move-to-roadmap", "plan-committee", "library", "appearance", "computer-use", "chat-timeline", "passkey-flow-verb", "list-preference", "phone-terminal", "agent-now", "ledger-run-index", "lead-thread-summary", "web-login-passkeys", "lead-work", "phase-effort", "turbo", "lead-pages", "gemini-memory-sessions", "crew-chat", "task-chat-indexes", "lead-profile"];

/** A file exactly as the v194 baseline made it, stamped v194: this build's baseline with v196's and v195's clauses
 * narrowed back (its shape is held to the one 0.9.132 shipped). */
function v194File(name = "v194.db"): string {
  const file = fileIn(name);
  const db = new DatabaseSync(file);
  try {
    db.exec(v194Schema());
    expect(schemaShape(db as never)).toBe(V194_SHAPE_SHA256);
    db.prepare("INSERT INTO schema_version (version) VALUES (194)").run();
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), T0);
  } finally { db.close(); }
  return file;
}

/** Rows in all seven tables, with rowid gaps and AUTOINCREMENT counters above the highest saved id. */
function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO runner (name, host, credential_hash, capacity, registered_at, heartbeat_at) VALUES ('r1', 'h', 'x', 1, '${T0}', '${T0}');
    INSERT INTO phase_config (scope, phase, provider, model, updated_at, updated_by) VALUES
      ('installation', 'plan', 'claude', 'opus', '${T0}', 'alex'), ('installation', 'build', 'opencode', NULL, '${T0}', 'alex'), ('/repo', 'review', 'codex', 'gpt-5', '${T0}', 'alex');
    INSERT INTO phase_tier_config (scope, phase, tier, provider, model, updated_at, updated_by) VALUES
      ('installation', 'build', 'light', 'gemini', 'flash', '${T0}', 'alex'), ('installation', 'plan', 'strong', 'antigravity', NULL, '${T0}', 'alex'), ('/repo', 'build', 'strong', 'goose', 'g', '${T0}', 'alex');
    INSERT INTO phase_tier_alternate (scope, phase, tier, provider, model, updated_at, updated_by) VALUES
      ('installation', 'build', 'routine', 'qwen', 'q', '${T0}', 'alex'), ('installation', 'plan', 'strong', 'openrouter', 'o', '${T0}', 'alex'), ('installation', 'build', 'light', 'cline', 'c', '${T0}', 'alex');
    INSERT INTO provider_readiness (runner, provider, state, reason, probe, observed_at) VALUES
      ('r1', 'claude', 'ready', 'logged in', 'identity', '${T0}'), ('r1', 'cursor', 'unknown', 'installed', 'version', '${T0}'), ('r1', 'codex', 'unavailable', 'no', 'login', '${T0}');
    INSERT INTO acp_attestation (provider, runner, conformance_version, launch_json, agent_name, agent_version, cli_version, models_json, checks_json, recorded_at, recorded_by) VALUES
      ('opencode', 'r1', 1, '{}', 'oc', '1', '1', '[]', '[]', '${T0}', 'alex'), ('cursor', 'r1', 1, '{}', 'cu', '1', '1', '[]', '[]', '${T0}', 'alex'), ('cline', 'r1', 1, '{}', 'cl', '1', '1', '[]', '[]', '${T0}', 'alex');
    INSERT INTO acp_billing (provider, runner, model, kind, set_at, set_by) VALUES
      ('qwen', 'r1', 'q', 'plan', '${T0}', 'alex'), ('goose', 'r1', 'g', 'metered', '${T0}', 'alex'), ('antigravity', 'r1', 'a', 'plan', '${T0}', 'alex');
    INSERT INTO acp_check_request (provider, runner, model, conformance_version, requested_by, requested_at, expires_at, state) VALUES
      ('opencode', 'r1', 'm', 1, 'alex', '${T0}', '${T0}', 'passed'), ('goose', 'r1', 'g', 1, 'alex', '${T0}', '${T0}', 'running'), ('cursor', 'r1', 'c', 1, 'alex', '${T0}', '${T0}', 'pending');
  `);
  // A gap in each table's rowids, and each AUTOINCREMENT counter past the highest id still saved.
  for (const table of TABLES) db.exec(`DELETE FROM ${table} WHERE rowid = (SELECT min(rowid) + 1 FROM ${table}); DELETE FROM ${table} WHERE rowid = (SELECT max(rowid) FROM ${table}) AND ${table.startsWith("acp_") ? "1" : "0"}`);
}

/** Every row of the seven tables with its rowid, the sequence counters, and their non-table catalog. */
function held(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      rows: Object.fromEntries(TABLES.map(table => [table, db.prepare(`SELECT rowid AS _rowid, * FROM ${table} ORDER BY rowid`).all().map(row => {
        // v198 added nullable `repo` to acp_check_request; v194 rows keep every v195 column unchanged with repo = null.
        if (table === "acp_check_request" && "repo" in row && row["repo"] === null) { const { repo: _repo, ...rest } = row; return rest; }
        // Old phase rows must acquire exactly a NULL effort.
        if ((table === "phase_config" || table === "phase_tier_config") && row["effort"] === null) {
          const { effort: _effort, ...rest } = row;
          return rest;
        }
        return row;
      })])),
      sequence: db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all(),
      // v206 added engine_dirty_* coexistence triggers on dispatch/gate source tables; every v194 index and trigger stays intact.
      objects: db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type <> 'table' AND name NOT LIKE 'engine_dirty_%' AND tbl_name IN (${TABLES.map(() => "?").join(",")}) ORDER BY type, name`).all(...TABLES),
    };
  } finally { db.close(); }
}

const tableSql = (db: DatabaseSync, table: string) => String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.["sql"]);

describe("v195: the newer ACP agents in the provider CHECKs", () => {
  test("the CHECK lists are the code's lists, and BASELINE_SCHEMA declares exactly them, once per widened table", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(195);
    // The next agent added to the code fails here until a migration widens the CHECKs (and BASELINE_SCHEMA with it).
    // v196 widened them for Pi, the one agent added since (migration-v196-every-agent.test.ts holds v196's lists).
    expect([...V195_PROVIDERS, "pi"]).toEqual([...PROVIDER_ID_VALUES]);
    expect([...V195_ACP_PROVIDERS]).toEqual([...ACP_PROVIDER_IDS]);
    // Every provider CHECK that names an ACP agent is one of the seven, with the whole list. (Other provider columns —
    // chat services, the direct and flexible chat harnesses, subagent and thread turns — name their own fixed sets.)
    // The v195 baseline is this build's with v196's widening narrowed back, and is exactly what the v195 build shipped.
    const declared = new Map<string, string[]>();
    const v195 = new DatabaseSync(":memory:");
    v195.exec(v195Schema());
    expect(schemaShape(v195 as never)).toBe(V195_SHAPE_SHA256);
    v195.close();
    for (const found of v195Schema().matchAll(/CREATE TABLE "?(\w+)"? \(([\s\S]*?)\n\);/g)) {
      const clauses = [...found[2]!.matchAll(/provider\s+IN\s*\([^)]*\)/g)].map(one => one[0])
        .filter(one => V195_ACP_PROVIDERS.some(id => one.includes(`'${id}'`)));
      if (clauses.length > 0) declared.set(found[1]!, clauses);
    }
    expect(Object.fromEntries(declared)).toEqual(Object.fromEntries(V195_WIDENED.map(([table, , after]) => [table, [after]])));
  });

  test("a v194 file upgrades keeping every row, rowid, counter, index and trigger, and lands on the baseline's exact shape", () => {
    const file = v194File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    const before = held(file);
    expect(before.objects.filter(one => one.sql !== null).map(one => one.name)).toEqual(["acp_attestation_live", "acp_billing_by", "acp_check_running"]);
    expect(before.sequence.filter(one => String(one.name).startsWith("acp_")).map(one => Number(one.seq))).toEqual([3, 3, 3]);
    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps).toEqual(ALL_STEPS);
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      // Past v195: v196 then widened the build tables again (everyAgentShapeProblem holds the current file).
      expect(everyAgentShapeProblem(store.handle)).toBeNull();
    } finally { store.close(); }
    expect(held(file)).toEqual(before);
    const reopen: string[] = [];
    openStore(file, { migrationStep: step => reopen.push(step) }).close();
    expect(reopen).toEqual([]);
    expect(held(file)).toEqual(before);
  });

  test("after the upgrade each newer agent inserts into every one of the seven tables; v194 refused them", () => {
    const file = v194File();
    const insert = (db: DatabaseSync, provider: string, n: number) => {
      db.prepare("INSERT INTO phase_config (scope, phase, provider, model, updated_at, updated_by) VALUES (?, 'build', ?, NULL, ?, 'alex')").run(`/r${n}`, provider, T0);
      db.prepare("INSERT INTO phase_tier_config (scope, phase, tier, provider, model, updated_at, updated_by) VALUES (?, 'build', 'strong', ?, NULL, ?, 'alex')").run(`/r${n}`, provider, T0);
      db.prepare("INSERT INTO phase_tier_alternate (scope, phase, tier, provider, model, updated_at, updated_by) VALUES (?, 'build', 'strong', ?, 'm', ?, 'alex')").run(`/r${n}`, provider, T0);
      db.prepare("INSERT INTO provider_readiness (runner, provider, state, reason, probe, observed_at) VALUES ('r1', ?, 'ready', 'ok', 'identity', ?)").run(provider, T0);
      db.prepare("INSERT INTO acp_attestation (provider, runner, conformance_version, launch_json, agent_name, agent_version, cli_version, models_json, checks_json, recorded_at, recorded_by) VALUES (?, 'r1', 1, '{}', 'a', '1', '1', '[]', '[]', ?, 'alex')").run(provider, T0);
      db.prepare("INSERT INTO acp_billing (provider, runner, model, kind, set_at, set_by) VALUES (?, 'r1', 'm', 'plan', ?, 'alex')").run(provider, T0);
      db.prepare("INSERT INTO acp_check_request (provider, runner, model, conformance_version, requested_by, requested_at, expires_at) VALUES (?, ?, 'm', 1, 'alex', ?, ?)").run(provider, `r${n}`, T0, T0);
    };
    const old = new DatabaseSync(file);
    old.exec(`INSERT INTO runner (name, host, credential_hash, capacity, registered_at, heartbeat_at) VALUES ('r1', 'h', 'x', 1, '${T0}', '${T0}')`);
    expect(() => insert(old, "grok", 0)).toThrow(/CHECK constraint failed/);
    old.close();
    openStore(file).close();
    const db = new DatabaseSync(file);
    try {
      NEW_AGENTS.forEach((provider, n) => insert(db, provider, n));
      for (const table of TABLES) expect(db.prepare(`SELECT provider FROM ${table} ORDER BY rowid`).all().map(row => row["provider"])).toEqual([...NEW_AGENTS]);
      // The widened lists still refuse an id no build knows.
      expect(() => insert(db, "nobody", 9)).toThrow(/CHECK constraint failed/);
    } finally { db.close(); }
  });

  test.each(TABLES)("a %s whose provider check is unknown refuses to open, and nothing is changed", table => {
    const file = v194File();
    const raw = new DatabaseSync(file);
    const [, before] = V195_WIDENED.find(([name]) => name === table)!;
    const version = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
    (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
    raw.exec("PRAGMA writable_schema = ON");
    raw.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?").run(before, before.replace("'goose',", ""), table);
    raw.exec(`PRAGMA schema_version = ${version + 1}`);
    raw.exec("PRAGMA writable_schema = OFF");
    raw.close();
    const steps: string[] = [];
    expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(new RegExp(`refusing to open — the ${table} table has an unknown shape`));
    expect(steps).toEqual(["epoch", "chat-attachments", "phone-via", "phone-approvals", "companion-push-tokens"]);
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readSchemaVersion(after)).toEqual({ ok: true, version: -194 });
      for (const [name, old, widened] of V195_WIDENED) {
        expect(tableSql(after, name)).not.toContain(widened);
        if (name !== table) expect(tableSql(after, name)).toContain(old);
      }
    } finally { after.close(); }
    // It stays refused on every later open: nothing is guessed at.
    expect(() => openStore(file)).toThrow(/unknown shape/);
  });

  test("a crash at the step leaves the file at v194's tables (the epoch marked), and the next open finishes it", () => {
    const file = v194File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    const before = held(file);
    expect(() => openStore(file, { migrationStep: step => { if (step === "acp-providers") throw new Error("crash-v195"); } })).toThrow(/crash-v195/);
    const half = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readSchemaVersion(half)).toEqual({ ok: true, version: -194 });
      for (const [table, old, widened] of V195_WIDENED) {
        expect(tableSql(half, table)).toContain(old);
        expect(tableSql(half, table)).not.toContain(widened);
      }
      expect(half.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_v195'").all()).toEqual([]);
    } finally { half.close(); }
    expect(held(file)).toEqual(before);
    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps.at(-1)).toBe(ALL_STEPS.at(-1));
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
    } finally { store.close(); }
    expect(held(file)).toEqual(before);
  });

  test("the step is idempotent: a file already widened (this build's baseline, stamped v194) migrates without a rebuild", () => {
    const file = fileIn("widened.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    raw.exec("UPDATE schema_version SET version = 194");
    const cookie = raw.prepare("PRAGMA schema_version").get();
    const pages = TABLES.map(table => raw.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table));
    raw.close();
    const steps: string[] = [];
    openStore(file, { migrationStep: step => steps.push(step) }).close();
    expect(steps).toEqual(ALL_STEPS);
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      // No table was dropped and made again: each keeps its root page, and the schema cookie did not move.
      expect(TABLES.map(table => after.prepare("SELECT rootpage FROM sqlite_master WHERE name = ?").get(table))).toEqual(pages);
      expect(after.prepare("PRAGMA schema_version").get()).toEqual(cookie);
      expect(schemaShape(after as never)).toBe(BASELINE_SHAPE_SHA256);
    } finally { after.close(); }
  });

  test("a current file that lost a widened clause refuses to open by name", () => {
    const file = fileIn("damaged.db");
    openStore(file).close();
    const raw = new DatabaseSync(file);
    const [, before, after] = V195_WIDENED.find(([table]) => table === "acp_check_request")!;
    const version = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
    (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
    raw.exec("PRAGMA writable_schema = ON");
    raw.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = 'acp_check_request'").run(after, before);
    raw.exec(`PRAGMA schema_version = ${version + 1}`);
    raw.exec("PRAGMA writable_schema = OFF");
    raw.close();
    const bytes = readFileSync(file);
    expect(() => openStore(file)).toThrow(new RegExp(`the acp_check_request table has an unknown shape \\(it can't record every agent\\), though the schema says v${SCHEMA_VERSION}`));
    expect(readFileSync(file).equals(bytes)).toBe(true);
  });

  test("end to end: `config set build --provider grok`, a tier and a candidate on grok, its readiness, billing and an ACP check request", async () => {
    const file = fileIn("orders.db");
    const lines: string[] = [];
    const run = (argv: string[]) => { lines.length = 0; const [command = "", ...rest] = argv; return runOperate(command, rest, line => lines.push(line), { databaseFile: file, now: new Date(T0) }); };
    expect(await run(["approver", "add", "alex", "--json"])).toBe(0);
    const token = JSON.parse(lines.join("\n")).token as string;
    expect(await run(["config", "set", "build", "--provider", "grok", "--model", "grok-code", "--as", "alex", "--token", token, "--json"])).toBe(0);
    expect(await run(["config", "set", "build", "--tier", "strong", "--provider", "droid", "--model", "d1", "--as", "alex", "--token", token, "--json"])).toBe(0);
    const store = openStore(file);
    try {
      expect(store.phaseConfig("installation", "build")).toMatchObject({ provider: "grok", model: "grok-code" });
      expect(store.phaseTierConfig("installation", "build", "strong")).toMatchObject({ provider: "droid", model: "d1" });
      const now = new Date(T0);
      store.setPhaseTierAlternate("installation", "build", "strong", "kiro", "k1", "alex", now);
      store.handle.exec(`INSERT INTO runner (name, host, credential_hash, capacity, registered_at, heartbeat_at) VALUES ('r1', 'h', 'x', 1, '${T0}', '${T0}')`);
      store.recordProviderReadiness("r1", NEW_AGENTS.map(provider => ({ provider, state: "ready" as const, reason: "installed", probe: "version" })), now);
      expect(store.handle.prepare("SELECT provider FROM provider_readiness WHERE runner = 'r1' ORDER BY provider").all().map(row => row["provider"])).toEqual([...NEW_AGENTS].sort());
      expect(store.declareAcpBilling({ provider: "copilot", runner: "r1", model: "c1", kind: "plan", by: "alex" }, now)).toBeGreaterThan(0);
      const check = store.requestAcpCheck({ provider: "grok", runner: "r1", model: "grok-code", by: "alex" }, now);
      expect(store.acpCheck(check)).toMatchObject({ provider: "grok", runner: "r1", model: "grok-code" });
    } finally { store.close(); }
  });
});
