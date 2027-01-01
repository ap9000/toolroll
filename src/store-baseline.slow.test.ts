import { randomBytes, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  BASELINE_SCHEMA,
  BASELINE_SCHEMA_VERSION,
  BASELINE_SHAPE_SHA256,
  schemaShape,
} from "./store-baseline.js";
import {
  MIN_COMPAT_SCHEMA_VERSION,
  openStore,
  readSchemaVersion,
  SCHEMA_VERSION,
  UPDATE_SAFE_MIGRATIONS,
  type Database,
} from "./store.js";
import { addApprover, approve, propose } from "./scope.js";
import { mintApiToken } from "./api-tokens.js";
import { CHECK_RECOVERY_HELD } from "./check-recovery-hold.js";
import { V177_SCHEMA } from "./workspace-identity-schema.js";
import { V197_ACP_CHECK_REQUEST_DDL } from "./acp-check-repo-schema.js";
import { v241Schema, V241_SHAPE_SHA256, v240Schema, V240_SHAPE_SHA256, v239Schema, V239_SHAPE_SHA256, v237Schema, V237_SHAPE_SHA256, v194Schema, v197Schema, V194_SHAPE_SHA256 } from "../test/schema-history.js";
import { baselineFile } from "../test/baseline.js";

const require = createRequire(import.meta.url);
const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string, options?: { readOnly?: boolean }) => Database };

const NOW = new Date("2026-11-20T00:00:00Z");
const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "store-baseline-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const p of dirs.splice(0)) rmSync(p, { recursive: true, force: true });
});

function makePopulatedDb(file: string): void {
  const s = openStore(file);
  try {
    s.createTask({ id: "kept", title: "Keep history" }, NOW);
    const who = addApprover(s, "synthetic", NOW);
    if (!who.ok) throw Error("fixture approver failed");
    for (const phase of ["build", "plan", "review"] as const) {
      s.setPhaseConfig("installation", phase, "codex", "gpt-5-codex", "synthetic", NOW);
    }
    s.placeTask(s.refFor("built-in", "kept").id, dirnameOf(file), {}, NOW);
    const proposed = propose(s, {
      taskId: "kept",
      goal: "Keep this exact approval",
      touches: ["."],
      acceptance: [{ id: "c1", statement: "Preserve history", how: null, evidence: ["check"] }],
      now: NOW,
    });
    const approved = approve(s, "kept", "synthetic", NOW, proposed.digest, who.token);
    if (!approved.ok) throw Error(`fixture approval: ${approved.reason}`);
    const token = mintApiToken();
    s.createApiToken(
      {
        id: token.id,
        account: "synthetic",
        name: "preserve",
        secretHash: token.hash,
        access: "read",
        expiresAt: "2027-11-20T00:00:00.000Z",
        by: "synthetic",
        projects: null,
        purpose: "api",
      },
      NOW,
    );
  } finally {
    s.close();
  }
}

function dirnameOf(file: string): string {
  return file.slice(0, file.lastIndexOf("/"));
}

function snapshot(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      version: db.prepare("SELECT version FROM schema_version").get(),
      catalog: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all(),
      schemaCookie: db.prepare("PRAGMA schema_version").get(),
      rows: Object.fromEntries(
        ["workspace_identity", "task", "task_scope", "approver", "credential", "action_ledger", "ledger_seal", "ledger_checkpoint"].map(
          t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()],
        ),
      ),
    };
  } finally {
    db.close();
  }
}

const ALL_STEPS = ["epoch", "chat-attachments", "phone-via", "phone-approvals", "companion-push-tokens", "acp-providers", "direct-chat-spend", "every-agent", "pi-threads", "plugin-bundles", "acp-check-repo", "fast-owner", "limit-samples", "run-crash-recoveries", "engine-base", "engine-triggers", "task-agents", "lead-step", "review-loop-v1", "roadmap", "storage-policy", "passkey-update-verb", "wait-until-landed", "dispatch-skip", "project-review-check", "grok-credential", "move-to-roadmap", "plan-committee", "library", "appearance", "computer-use", "chat-timeline", "passkey-flow-verb", "list-preference", "phone-terminal", "agent-now", "ledger-run-index", "lead-thread-summary", "web-login-passkeys", "lead-work", "phase-effort", "turbo", "lead-pages", "gemini-memory-sessions", "crew-chat", "task-chat-indexes", "lead-profile"];

describe("Current baseline and live compatibility", () => {
  test("BASELINE_SCHEMA executes cleanly to the pinned digest without unused eval tables", () => {
    expect(BASELINE_SCHEMA_VERSION).toBe(243);
    expect(SCHEMA_VERSION).toBe(243);
    expect(MIN_COMPAT_SCHEMA_VERSION).toBe(190);
    expect([...UPDATE_SAFE_MIGRATIONS]).toEqual([191, 192, 193, 194, 195, 196, 197, 198, 199, 200, 201, 202, 203, 204, 205, 206, 207, 208, 209, 210, 211, 212, 213, 214, 215, 216, 217, 218, 219, 220, 221, 222, 223, 224, 225, 226, 227, 228, 229, 230, 231, 232, 233, 234, 235, 236, 237, 238, 239, 240, 241, 242, 243]);

    const db = new DatabaseSync(":memory:");
    try {
      db.exec(BASELINE_SCHEMA);
      expect(schemaShape(db)).toBe(BASELINE_SHAPE_SHA256);
      expect(db.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all() as { name: string }[]).map(
        r => r.name,
      );
      expect(tables).not.toContain("eval_baseline_pin");
      expect(tables).not.toContain("eval_debt");
      expect(tables).not.toContain("check_progress");
      expect(tables).toContain("execution_slot");
      expect(tables).toContain("task_dispatch_state");
      expect(tables).toContain("engine_dirty");
      expect(tables).toContain("engine_event");
      expect(tables).toContain("housekeeping_cursor");
      expect(tables).toContain("lead_step");
      expect(tables).toContain("review_pass");
      expect(tables).toContain("finding_event");
      expect(tables).toContain("finding_occurrence");
      expect(tables).toContain("review_check_receipt");
      expect(tables).toContain("roadmap_board");
      expect(tables).toContain("roadmap_item");
      expect(tables).toContain("roadmap_event");
      expect(tables).toContain("dispatch_skip");
      expect(tables).toContain("project_review_check");
      expect(tables).toContain("task_plan_mode");
      expect(tables).toContain("list_preference");
      expect(tables).toContain("turbo_project");
      expect(tables).toContain("turbo_step");
      expect(tables).toContain("lead_turn_page_ref");
      expect(tables).toEqual(expect.arrayContaining(["crew_pin", "crew_message_setup"]));
      expect(tables.filter(name => !name.startsWith("memory_search_") && !name.startsWith("library_search_fts_"))).toHaveLength(445);
    } finally {
      db.close();
    }
  });

  test("fresh open initializes at v225 directly with zero migrations and idempotent reopen", () => {
    const dir = scratch();
    const file = join(dir, "fresh.db");
    const steps: string[] = [];
    const s = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps).toEqual([]);
      expect(readSchemaVersion(s.handle)).toEqual({ ok: true, version: 243 });
      expect(schemaShape(s.handle)).toBe(BASELINE_SHAPE_SHA256);
      const id = s.handle.prepare("SELECT singleton, workspace_id, recovery_generation FROM workspace_identity").get();
      expect(id).toMatchObject({ singleton: 1 });
    } finally {
      s.close();
    }

    const before = snapshot(file);
    const reopenSteps: string[] = [];
    const s2 = openStore(file, { migrationStep: step => reopenSteps.push(step) });
    s2.close();
    expect(reopenSteps).toEqual([]);
    expect(snapshot(file)).toEqual(before);
  });

  test.each([[237, v237Schema, V237_SHAPE_SHA256], [239, v239Schema, V239_SHAPE_SHA256], [240, v240Schema, V240_SHAPE_SHA256], [241, v241Schema, V241_SHAPE_SHA256]] as const)("upgrading an existing workspace keeps its identity and leaves crew chat off (%i)", (version, schema, hash) => {
    const file = join(scratch(), "store.db");
    const db = new DatabaseSync(file);
    db.exec(schema());
    expect(schemaShape(db)).toBe(hash);
    db.prepare("INSERT INTO schema_version VALUES(?)").run(version);
    db.prepare("INSERT INTO team_lead(id,name,instructions,status,created_by,created_at) VALUES('design','Design','Review layouts','paused','ana',?)").run(NOW.toISOString());
    const id = randomUUID();
    db.prepare("INSERT INTO workspace_identity(singleton,workspace_id,recovery_generation,created_at) VALUES(1,?,?,?)")
      .run(id, randomBytes(16).toString("hex"), NOW.toISOString());
    db.close();
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("SELECT workspace_id FROM workspace_identity").get()).toEqual({ workspace_id: id });
      expect(store.handle.prepare("SELECT * FROM team_lead WHERE id='design'").get()).toMatchObject({
        name: "Design", instructions: "Review layouts", status: "paused", revision: 1,
        avatar_shape: "arch", avatar_color: "lead", avatar_accessory: "none", domain_summary: "",
      });
      expect(store.handle.prepare("SELECT * FROM crew_board").all()).toEqual([]);
      expect(store.handle.prepare("SELECT * FROM lead_turn_page_ref").all()).toEqual([]);
    } finally { store.close(); }
  });

  test("The current baseline file opens idempotently with zero migrations", () => {
    const dir = scratch();
    const file = baselineFile(join(dir, "seeded.db"));
    const steps: string[] = [];
    const s = openStore(file, { migrationStep: step => steps.push(step) });
    s.close();
    expect(steps).toEqual([]);
  });

  test.each([190, 191, 192, 193, 194, 195, -190, -191, -192, -193, -194, -195])(
    "v%s database with populated history and leftover legacy tables upgrades preserving all rows",
    version => {
      const dir = scratch();
      const file = join(dir, `compat-${version}.db`);
      makePopulatedDb(file);

      const raw = new DatabaseSync(file);
      try {
        if (Math.abs(version) === 190) {
          raw.exec("DROP TABLE IF EXISTS chat_attachment; DROP TABLE IF EXISTS companion_upload; DROP TABLE IF EXISTS phone_approval_policy; DROP TABLE IF EXISTS companion_push_token;");
        } else if (Math.abs(version) === 191 || Math.abs(version) === 192) {
          raw.exec("DROP TABLE IF EXISTS phone_approval_policy; DROP TABLE IF EXISTS companion_push_token;");
        } else if (Math.abs(version) === 193) {
          raw.exec("DROP TABLE IF EXISTS companion_push_token;");
        }
        // Harmless leftover tables from older builds (v190..v194 DBs already on disk) must not block upgrade/open.
        raw.exec(`
          CREATE TABLE IF NOT EXISTS eval_baseline_pin (id INTEGER PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS eval_debt (id INTEGER PRIMARY KEY);
          CREATE TABLE IF NOT EXISTS telegram_outbound_message (id INTEGER PRIMARY KEY);
        `);
        raw.prepare("UPDATE schema_version SET version = ?").run(version);
      } finally {
        raw.close();
      }

      const before = snapshot(file);
      const inode = statSync(file);
      const steps: string[] = [];
      const upgraded = openStore(file, { migrationStep: step => steps.push(step) });
      try {
        expect(steps).toEqual(ALL_STEPS);
        expect(readSchemaVersion(upgraded.handle)).toEqual({ ok: true, version: 243 });
        expect(upgraded.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
        expect(upgraded.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        upgraded.close();
      }

      const after = snapshot(file);
      expect(after.version?.["version"]).toBe(243);
      expect(after.rows).toEqual(before.rows);
      expect(statSync(file).ino).toBe(inode.ino);
      expect(statSync(file).dev).toBe(inode.dev);

      // Reopen is idempotent with zero migrations.
      const reopenSteps: string[] = [];
      openStore(file, { migrationStep: step => reopenSteps.push(step) }).close();
      expect(reopenSteps).toEqual([]);
    },
  );

  test("a populated v194 file (the v194 baseline's provider CHECKs) migrates to exactly the baseline's shape, keeping every row", () => {
    const dir = scratch();
    const seedFile = join(dir, "seed.db");
    makePopulatedDb(seedFile);
    const seed = new DatabaseSync(seedFile, { readOnly: true });
    const file = join(dir, "true-194.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v194Schema());
      expect(schemaShape(raw)).toBe(V194_SHAPE_SHA256);
      raw.exec("PRAGMA foreign_keys = OFF");
      for (const tbl of ["workspace_identity", "installation_fact", "approver", "credential", "phase_config", "task", "task_ref", "task_scope", "approval_vote", "scope_approval_vote", "scope_author"]) {
        const exists = raw.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl);
        if (exists === undefined) continue;
        const rows = seed.prepare(`SELECT * FROM "${tbl}"`).all() as Record<string, unknown>[];
        if (rows.length === 0) continue;
        const targetCols = new Set((raw.prepare(`PRAGMA table_info("${tbl}")`).all() as { name?: unknown }[]).map(one => String(one.name)));
        const cols = Object.keys(rows[0]!).filter(col => targetCols.has(col));
        const ins = raw.prepare(`INSERT INTO "${tbl}" (${cols.map(c => `"${c}"`).join(",")}) VALUES (${cols.map(() => "?").join(",")})`);
        for (const r of rows) ins.run(...cols.map(c => r[c] as never));
      }
      raw.prepare("INSERT INTO schema_version (version) VALUES (194)").run();
      raw.exec("PRAGMA foreign_keys = ON");
      expect(schemaShape(raw)).toBe(V194_SHAPE_SHA256);
    } finally {
      seed.close();
      raw.close();
    }
    const before = snapshot(file);
    const steps: string[] = [];
    const upgraded = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps).toEqual(ALL_STEPS);
      expect(schemaShape(upgraded.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(upgraded.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(upgraded.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(upgraded.handle.prepare("SELECT provider, model FROM phase_config ORDER BY phase").all()).toEqual([
        { provider: "codex", model: "gpt-5-codex" }, { provider: "codex", model: "gpt-5-codex" }, { provider: "codex", model: "gpt-5-codex" },
      ]);
    } finally {
      upgraded.close();
    }
    expect(snapshot(file).rows).toEqual({ ...before.rows, task_scope: before.rows["task_scope"]!.map(row => ({ ...row, computer_use_json: null })) });
  });

  test("a real v197 file, whose acp_check_request an earlier rebuild stored with a quoted name, migrates to the baseline's shape", () => {
    const dir = scratch();
    const file = join(dir, "quoted-197.db");
    const raw = new DatabaseSync(file);
    try {
      raw.exec(v197Schema());
      raw.exec("DROP TABLE acp_check_request");
      raw.exec(V197_ACP_CHECK_REQUEST_DDL.replace(/^CREATE TABLE acp_check_request \(/, 'CREATE TABLE "acp_check_request" ('));
      raw.exec("CREATE UNIQUE INDEX acp_check_running ON acp_check_request (runner) WHERE state = 'running'");
      raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-12-04T00:00:00.000Z')").run(randomUUID(), randomBytes(16).toString("hex"));
      raw.prepare("INSERT INTO acp_check_request (provider, runner, model, conformance_version, requested_by, requested_at, expires_at) VALUES ('antigravity', 'r1', 'm1', 1, 'alex', '2026-12-04T00:00:00.000Z', '2026-12-04T00:30:00.000Z')").run();
      raw.prepare("INSERT INTO schema_version (version) VALUES (197)").run();
      expect(String((raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'acp_check_request'").get() as { sql: string }).sql)).toMatch(/^CREATE TABLE "acp_check_request"/);
    } finally {
      raw.close();
    }
    const upgraded = openStore(file);
    try {
      expect(schemaShape(upgraded.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(upgraded.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(upgraded.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(upgraded.handle.prepare("SELECT provider, runner, model, repo FROM acp_check_request").all()).toEqual([
        { provider: "antigravity", runner: "r1", model: "m1", repo: null },
      ]);
    } finally {
      upgraded.close();
    }
  });

  test.each([189, -189, 107, -107, 47, 1])(
    "version %s (< 190) fails closed before any DDL with upgrade-through-v0.9.131 guidance",
    version => {
      const dir = scratch();
      const file = baselineFile(join(dir, `old-${version}.db`), version);
      const originalBytes = readFileSync(file);
      const before = snapshot(file);
      const steps: string[] = [];

      expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(/older than v190.*v0\.9\.131/);
      expect(steps).toEqual([]);
      expect(snapshot(file)).toEqual(before);
      expect(readFileSync(file).equals(originalBytes)).toBe(true);
    },
  );

  test("version 0 refuses before DDL as an impossible schema version", () => {
    const dir = scratch();
    const file = baselineFile(join(dir, "old-0.db"), 0);
    const originalBytes = readFileSync(file);
    const before = snapshot(file);
    const steps: string[] = [];

    expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(/schema_version is 0, which no build ever wrote/);
    expect(steps).toEqual([]);
    expect(snapshot(file)).toEqual(before);
    expect(readFileSync(file).equals(originalBytes)).toBe(true);
  });

  test("-SCHEMA_VERSION (-203) refuses without touching the database", () => {
    const dir = scratch();
    const file = baselineFile(join(dir, "impossible.db"), -SCHEMA_VERSION);
    const originalBytes = readFileSync(file);
    const before = snapshot(file);
    const steps: string[] = [];

    expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(/mid-flight marker no build ever wrote/);
    expect(steps).toEqual([]);
    expect(snapshot(file)).toEqual(before);
    expect(readFileSync(file).equals(originalBytes)).toBe(true);
  });

  test("190/-190/200 reject missing or damaged workspace_identity before DDL", () => {
    for (const version of [190, -190, SCHEMA_VERSION]) {
      for (const damage of ["table", "row", "guard", "metadata"] as const) {
        const dir = scratch();
        const file = baselineFile(join(dir, `id-${version}-${damage}.db`), version);
        const db = new DatabaseSync(file);
        if (damage === "table") db.exec("DROP TABLE workspace_identity");
        if (damage === "guard") db.exec("DROP TRIGGER workspace_identity_immutable");
        if (damage === "row") {
          db.exec("DROP TRIGGER workspace_identity_not_deleted; DELETE FROM workspace_identity");
          db.exec(V177_SCHEMA.slice(V177_SCHEMA.indexOf("CREATE TRIGGER IF NOT EXISTS workspace_identity_not_deleted")));
        }
        if (damage === "metadata") db.exec("PRAGMA ignore_check_constraints=ON; UPDATE workspace_identity SET recovery_generation='damaged'");
        db.close();

        const originalBytes = readFileSync(file);
        const raw = new DatabaseSync(file, { readOnly: true });
        const catalog = raw.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all();
        const cookie = raw.prepare("PRAGMA schema_version").get();
        raw.close();

        const steps: string[] = [];
        expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(/workspace identity/);
        expect(steps).toEqual([]);
        expect(readFileSync(file).equals(originalBytes)).toBe(true);

        const after = new DatabaseSync(file, { readOnly: true });
        expect(after.prepare("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").all()).toEqual(catalog);
        expect(after.prepare("PRAGMA schema_version").get()).toEqual(cookie);
        after.close();
      }
    }
  });

  test("190/-190/200 reject missing or variant action_ledger_action index before DDL", () => {
    for (const [version, damage] of [
      [190, "missing"],
      [190, "variant"],
      [190, "ordinary"],
      [-190, "variant"],
      [SCHEMA_VERSION, "missing"],
      [SCHEMA_VERSION, "variant"],
      [SCHEMA_VERSION, "ordinary"],
    ] as const) {
      const dir = scratch();
      const file = baselineFile(join(dir, `idx-${version}-${damage}.db`), version);
      const db = new DatabaseSync(file);
      db.exec("DROP INDEX IF EXISTS action_ledger_action");
      if (damage === "variant") db.exec("CREATE INDEX action_ledger_action ON action_ledger(actor,id)");
      if (damage === "ordinary") db.exec("CREATE INDEX action_ledger_action ON action_ledger(action,id)");
      db.close();

      const originalBytes = readFileSync(file);
      const before = snapshot(file);
      const steps: string[] = [];
      expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(/action ledger action index/);
      expect(steps).toEqual([]);
      expect(snapshot(file)).toEqual(before);
      expect(readFileSync(file).equals(originalBytes)).toBe(true);
    }
  });

  test("v193 plans partial index lookup for CHECK_RECOVERY_HELD and INTEGER PRIMARY KEY for candidate q", () => {
    const s = openStore(":memory:");
    try {
      const global = s.handle.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM action_ledger WHERE action=? LIMIT 1").all(CHECK_RECOVERY_HELD);
      expect(global.some(r => /SEARCH.*action_ledger_action.*action=\?/.test(String(r["detail"])))).toBe(true);
      const source = readFileSync(new URL("./check-recovery-hold.ts", import.meta.url), "utf8");
      const sql = /const events = store\.handle\.prepare\(`([\s\S]*?)`\)/.exec(source)?.[1];
      if (sql === undefined) throw Error("actual reader query missing");
      const plan = s.handle.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(CHECK_RECOVERY_HELD, "[1]", '["kept"]', "[1]", '["kept"]', "[1]");
      expect(plan.some(r => /SEARCH h USING INDEX action_ledger_action/.test(String(r["detail"])))).toBe(true);
      expect(plan.some(r => /SEARCH q USING INTEGER PRIMARY KEY/.test(String(r["detail"])))).toBe(true);
      expect(sql).toContain("CAST(q.id AS TEXT) = h.outcome");
      expect(sql).toContain("json_extract(h.detail, '$.r')");
      expect(sql).toContain("h.task_id IN");
    } finally {
      s.close();
    }
  });

  test("the packaged engine is built for this same schema", () => {
    const contract = JSON.parse(readFileSync(new URL("../tui/crates/toolroll-engine/src/schema-contract.json", import.meta.url), "utf8"));
    expect(contract).toMatchObject({ schemaVersion: BASELINE_SCHEMA_VERSION, baselineShapeSha256: BASELINE_SHAPE_SHA256 });
  });

  test("src/store.ts no longer embeds pre-v190 migration DDL or migrator constants", () => {
    const storeSource = readFileSync(new URL("./store.ts", import.meta.url), "utf8");
    const preV190Ids = [...storeSource.matchAll(/\bV(1[0-8]\d)_[A-Z_]+\b/g)].map(m => m[0]);
    const allowedLive = new Set(["V149_TABLES", "V149_REPO_TABLES", "V177_SCHEMA", "V177_OBJECTS", "V178_INDEX", "V178_SCHEMA"]);
    expect(preV190Ids.filter(id => !allowedLive.has(id))).toEqual([]);
    expect(storeSource).not.toMatch(/const SCHEMA\s*=/);
    expect(storeSource).not.toMatch(/mergeCredentialsForV118/);
  });
});
