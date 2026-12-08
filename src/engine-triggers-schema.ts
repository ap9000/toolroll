/**
 * v206 (Slice 1): Coexistence invalidation triggers (`engine_dirty_*`) and `decision` column cleanup.
 *
 * 1. Atomically rebuilds `decision` (preserving `v192`'s `phoneViaShapeProblem` untouched for v192..v205):
 *    - Widens `superseded_reason` CHECK to `IN ('scope-changed','cancelled','contestant')`.
 *    - Backfills `superseded_reason = COALESCE(superseded_reason, CASE WHEN contestant IS NOT NULL THEN 'contestant' ELSE NULL END)`
 *      so historical pre-v115 contestant answers remain permanently excluded by `attachAnswers`.
 *    - Drops dead columns `contestant`, `closed_reason`, `session_turn`, `delivered_turn`.
 *    - Recreates `work_open_decision`, `one_open_decision_per_run`, and the 3 `ledger_decision_*` triggers.
 * 2. Installs all 34 audited `engine_dirty_*` coexistence triggers covering every dispatch/gate source table
 *    so `toolroll-engine` maintains `task_dispatch_state` incrementally while TS still owns domain writes.
 *    Each trigger uses an O(1) B-tree span guard (`MAX(seq) - MIN(seq) < 50000`) so offline CLI usage
 *    cannot grow `engine_dirty` without bound.
 *
 * `deploy_in_flight` is intentionally preserved (actively written by deploy-browser/deploy-candidate).
 */
import type { Database } from "./store.js";

export const V206_STEPS = Object.freeze(["engine-triggers"] as const);

const NOW_ISO = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const CAP_GUARD = "COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) < 50000";

export const DECISION_V206_CREATE_SQL = `CREATE TABLE "decision" (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run            INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  urgency        TEXT NOT NULL CHECK (urgency IN ('blocking')),
  state          TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','expired','answered')),
  recap          TEXT NOT NULL,
  question       TEXT NOT NULL,
  options        TEXT NOT NULL,
  recommendation TEXT NOT NULL,
  assignee       TEXT,
  -- Attention metadata only. A deadline is never a hold expiry: a blocking
  -- decision that goes overdue becomes 'expired' and MORE visible, not a
  -- task that quietly dispatches itself unanswered.
  deadline       TEXT,
  created_at     TEXT NOT NULL,
  answered_at    TEXT,
  answered_by    TEXT,
  answered_via   TEXT CHECK (answered_via IN ('cli','web','telegram','slack','discord','teams','phone')),
  choice         TEXT,
  note           TEXT,
  superseded_reason TEXT CHECK (superseded_reason IN ('scope-changed','cancelled','contestant'))
)`;

export const DECISION_V206_INDEXES_SQL = [
  "CREATE INDEX work_open_decision ON decision (run, id DESC) WHERE state <> 'answered' AND answered_at IS NULL",
  "CREATE UNIQUE INDEX one_open_decision_per_run ON decision (run) WHERE state IN ('open','expired')",
] as const;

export const DECISION_V206_TRIGGERS_SQL = [
  `CREATE TRIGGER ledger_decision_opened AFTER INSERT ON decision BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.created_at,'system',(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision opened',NEW.state,'work');
END`,
  `CREATE TRIGGER ledger_decision_answered AFTER UPDATE OF answered_at ON decision
WHEN NEW.answered_at IS NOT NULL AND OLD.answered_at IS NULL AND NEW.superseded_reason IS NULL BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.answered_at,COALESCE(NEW.answered_by,'system'),(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision answered',NEW.state,'work');
END`,
  `CREATE TRIGGER ledger_decision_closed AFTER UPDATE OF answered_at ON decision
WHEN NEW.answered_at IS NOT NULL AND OLD.answered_at IS NULL AND NEW.superseded_reason IS NOT NULL BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.answered_at,COALESCE(NEW.answered_by,'system'),(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision closed',NEW.superseded_reason,'work');
END`,
] as const;

function dirtyInsert(kind: "task" | "task_id" | "blocker_task" | "gate", keyExpr: string, extraWhere?: string): string {
  const cond = extraWhere === undefined ? CAP_GUARD : `(${extraWhere}) AND ${CAP_GUARD}`;
  return `INSERT INTO engine_dirty(kind,key_id,created_at) SELECT '${kind}',${keyExpr},${NOW_ISO} WHERE ${cond};`;
}

function gateTriggers(table: string, gateKey: string, updateCols: readonly string[]): string[] {
  const keyExpr = `'${gateKey}'`;
  return [
    `CREATE TRIGGER engine_dirty_${table}_ins AFTER INSERT ON ${table} BEGIN ${dirtyInsert("gate", keyExpr)} END`,
    `CREATE TRIGGER engine_dirty_${table}_upd AFTER UPDATE OF ${updateCols.join(", ")} ON ${table} BEGIN ${dirtyInsert("gate", keyExpr)} END`,
    `CREATE TRIGGER engine_dirty_${table}_del AFTER DELETE ON ${table} BEGIN ${dirtyInsert("gate", keyExpr)} END`,
  ];
}

function taskRefTriggers(table: string, col: string, updateCols?: readonly string[]): string[] {
  const list = [
    `CREATE TRIGGER engine_dirty_${table}_ins AFTER INSERT ON ${table} BEGIN ${dirtyInsert("task", `CAST(NEW.${col} AS TEXT)`)} END`,
    `CREATE TRIGGER engine_dirty_${table}_del AFTER DELETE ON ${table} BEGIN ${dirtyInsert("task", `CAST(OLD.${col} AS TEXT)`)} END`,
  ];
  if (updateCols !== undefined && updateCols.length > 0) {
    const oldExtra = updateCols.includes(col)
      ? ` ${dirtyInsert("task", `CAST(OLD.${col} AS TEXT)`, `OLD.${col} IS NOT NEW.${col}`)}`
      : "";
    list.splice(
      1,
      0,
      `CREATE TRIGGER engine_dirty_${table}_upd AFTER UPDATE OF ${updateCols.join(", ")} ON ${table} BEGIN ${dirtyInsert("task", `CAST(NEW.${col} AS TEXT)`)}${oldExtra} END`,
    );
  }
  return list;
}

function taskIdTriggers(table: string, col: string, updateCols?: readonly string[]): string[] {
  const list = [
    `CREATE TRIGGER engine_dirty_${table}_ins AFTER INSERT ON ${table} BEGIN ${dirtyInsert("task_id", `NEW.${col}`)} END`,
    `CREATE TRIGGER engine_dirty_${table}_del AFTER DELETE ON ${table} BEGIN ${dirtyInsert("task_id", `OLD.${col}`)} END`,
  ];
  if (updateCols !== undefined && updateCols.length > 0) {
    list.splice(
      1,
      0,
      `CREATE TRIGGER engine_dirty_${table}_upd AFTER UPDATE OF ${updateCols.join(", ")} ON ${table} BEGIN ${dirtyInsert("task_id", `NEW.${col}`)} END`,
    );
  }
  return list;
}

/**
 * Every v206 coexistence trigger (34 audited source tables, exact column names from BASELINE_SCHEMA).
 */
export const V206_ENGINE_DIRTY_TRIGGERS: readonly string[] = [
  // 1. task
  `CREATE TRIGGER engine_dirty_task_ins AFTER INSERT ON task BEGIN ${dirtyInsert("task_id", "NEW.id")} END`,
  `CREATE TRIGGER engine_dirty_task_upd AFTER UPDATE OF state, priority ON task BEGIN ${dirtyInsert("task_id", "NEW.id")} ${dirtyInsert("blocker_task", "NEW.id")} END`,
  `CREATE TRIGGER engine_dirty_task_del AFTER DELETE ON task BEGIN ${dirtyInsert("task_id", "OLD.id")} ${dirtyInsert("blocker_task", "OLD.id")} END`,

  // 2. task_ref
  ...taskRefTriggers("task_ref", "id", [
    "repo", "assigned_runner", "plan", "plan_strikes", "agent_provider", "agent_model",
    "plan_provider", "plan_model", "auth_wait_pause", "planning_generation",
    "fast_start_at", "fast_start_until", "route_overrides_json", "route_tier",
  ]),

  // 3. task_scope
  ...taskIdTriggers("task_scope", "task_id", [
    "digest", "approved_at", "approved_digest", "approval_basis", "mode_digest",
    "profile_state", "unresolved_reason", "approved_route_json", "proposed_route_json",
    "approved_profile_json", "profile_json", "approved_chain_json", "proposed_chain_json",
    "route_era", "proposed_via",
  ]),

  // 4. task_archive
  ...taskRefTriggers("task_archive", "task_ref"),

  // 5. hold
  ...taskRefTriggers("hold", "task_ref", ["task_ref", "owner_kind", "until"]),

  // 6. claim
  ...taskRefTriggers("claim", "task_ref", ["released_at", "expires_at", "runner", "incarnation"]),

  // 7. run
  ...taskRefTriggers("run", "task_ref", ["outcome", "role", "provider_started_at", "chain_cycle", "chain_index"]),

  // 8. run_stop
  ...taskRefTriggers("run_stop", "task_ref", ["settled_at", "resumed_at"]),

  // 9. decision (resolves task_ref via run)
  `CREATE TRIGGER engine_dirty_decision_ins AFTER INSERT ON decision WHEN (SELECT task_ref FROM run WHERE id = NEW.run) IS NOT NULL BEGIN ${dirtyInsert("task", "CAST((SELECT task_ref FROM run WHERE id = NEW.run) AS TEXT)")} END`,
  `CREATE TRIGGER engine_dirty_decision_upd AFTER UPDATE OF state, answered_at, superseded_reason ON decision WHEN (SELECT task_ref FROM run WHERE id = NEW.run) IS NOT NULL BEGIN ${dirtyInsert("task", "CAST((SELECT task_ref FROM run WHERE id = NEW.run) AS TEXT)")} END`,
  `CREATE TRIGGER engine_dirty_decision_del AFTER DELETE ON decision WHEN (SELECT task_ref FROM run WHERE id = OLD.run) IS NOT NULL BEGIN ${dirtyInsert("task", "CAST((SELECT task_ref FROM run WHERE id = OLD.run) AS TEXT)")} END`,

  // 10. lead_sweep_task
  ...taskIdTriggers("lead_sweep_task", "root_task"),

  // 11. task_edge
  `CREATE TRIGGER engine_dirty_task_edge_ins AFTER INSERT ON task_edge BEGIN ${dirtyInsert("task_id", "NEW.blocked")} END`,
  `CREATE TRIGGER engine_dirty_task_edge_upd AFTER UPDATE OF blocked, blocker ON task_edge BEGIN ${dirtyInsert("task_id", "NEW.blocked")} ${dirtyInsert("task_id", "OLD.blocked", "OLD.blocked IS NOT NEW.blocked")} END`,
  `CREATE TRIGGER engine_dirty_task_edge_del AFTER DELETE ON task_edge BEGIN ${dirtyInsert("task_id", "OLD.blocked")} END`,

  // 12. external_mirror
  ...taskIdTriggers("external_mirror", "local_task_id", ["remote_state", "dispatch_ok", "sync_generation", "close_generation"]),

  // 13. fallback_walk
  ...taskRefTriggers("fallback_walk", "task_ref", ["state", "cursor", "scope_digest", "chain_digest", "closed_reason"]),

  // 14. runner
  ...gateTriggers("runner", "runner", ["repos", "capacity", "retired_at", "agents"]),

  // 15. watch_lease (renewals do not spam engine_dirty; owner/generation changes do)
  `CREATE TRIGGER engine_dirty_watch_lease_ins AFTER INSERT ON watch_lease BEGIN ${dirtyInsert("gate", "'watch_lease'")} END`,
  `CREATE TRIGGER engine_dirty_watch_lease_upd AFTER UPDATE OF owner, generation ON watch_lease WHEN OLD.owner IS NOT NEW.owner OR OLD.generation IS NOT NEW.generation BEGIN ${dirtyInsert("gate", "'watch_lease'")} END`,
  `CREATE TRIGGER engine_dirty_watch_lease_del AFTER DELETE ON watch_lease BEGIN ${dirtyInsert("gate", "'watch_lease'")} END`,

  // 16. provider_readiness
  ...gateTriggers("provider_readiness", "provider_readiness", ["state", "reason", "probe", "observed_at"]),

  // 17. quota
  ...gateTriggers("quota", "quota", ["state", "reset_at", "reason"]),

  // 18. provider_limit
  ...gateTriggers("provider_limit", "provider_limit", ["reached", "resets_at", "used_percent"]),

  // 19. provider_auth_pause
  ...gateTriggers("provider_auth_pause", "provider_auth_pause", ["lifted_at", "last_trial_at", "resumed"]),

  // 20. operating_mode
  ...gateTriggers("operating_mode", "operating_mode", ["digest", "absolute_expiry", "revoked_at", "terms_json"]),

  // 21. mode_rail
  ...gateTriggers("mode_rail", "mode_rail", ["reserved_starts"]),

  // 22. capability
  ...gateTriggers("capability", "capability", ["status", "expires_at"]),

  // 23. org_policy
  ...gateTriggers("org_policy", "org_policy", ["providers_json", "models_json", "ceiling"]),

  // 24. budget
  ...gateTriggers("budget", "budget", ["limit_microusd", "hard_stop", "removed_at"]),

  // 25. spend_defaults
  ...gateTriggers("spend_defaults", "spend_defaults", ["build_per_run_microusd"]),

  // 26. fallback_setting
  ...gateTriggers("fallback_setting", "fallback_setting", ["entries_json", "paid_granted_at"]),

  // 27. acp_attestation
  ...gateTriggers("acp_attestation", "acp_attestation", ["revoked_at", "launch_json"]),

  // 28. phase_config
  ...gateTriggers("phase_config", "phase_config", ["provider", "model"]),

  // 29. route_rule
  ...gateTriggers("route_rule", "route_rule", ["state", "ended_at"]),

  // 30. sync_ledger
  ...gateTriggers("sync_ledger", "sync_ledger", ["finished_at", "outcome", "generation"]),

  // 31. run_check (release checks only)
  `CREATE TRIGGER engine_dirty_run_check_ins AFTER INSERT ON run_check WHEN NEW.release = 1 BEGIN ${dirtyInsert("gate", "'release_check'")} END`,
  `CREATE TRIGGER engine_dirty_run_check_upd AFTER UPDATE OF status, release, final ON run_check WHEN NEW.release = 1 OR OLD.release = 1 BEGIN ${dirtyInsert("gate", "'release_check'")} END`,
  `CREATE TRIGGER engine_dirty_run_check_del AFTER DELETE ON run_check WHEN OLD.release = 1 BEGIN ${dirtyInsert("gate", "'release_check'")} END`,

  // 32. release_authority & release_operation
  ...gateTriggers("release_authority", "release", ["state"]),
  ...gateTriggers("release_operation", "release", ["state"]),

  // 33. project
  ...gateTriggers("project", "project", ["path", "fast_start"]),
];

type Column = readonly [name: string, type: string, notnull: number, pk: number];

const DECISION_V206_COLUMNS: readonly Column[] = [
  ["id", "INTEGER", 0, 1],
  ["run", "INTEGER", 1, 0],
  ["urgency", "TEXT", 1, 0],
  ["state", "TEXT", 1, 0],
  ["recap", "TEXT", 1, 0],
  ["question", "TEXT", 1, 0],
  ["options", "TEXT", 1, 0],
  ["recommendation", "TEXT", 1, 0],
  ["assignee", "TEXT", 0, 0],
  ["deadline", "TEXT", 0, 0],
  ["created_at", "TEXT", 1, 0],
  ["answered_at", "TEXT", 0, 0],
  ["answered_by", "TEXT", 0, 0],
  ["answered_via", "TEXT", 0, 0],
  ["choice", "TEXT", 0, 0],
  ["note", "TEXT", 0, 0],
  ["superseded_reason", "TEXT", 0, 0],
];

const RUN_STOP_V192_COLUMNS: readonly Column[] = [
  ["run", "INTEGER", 0, 1],
  ["task_ref", "INTEGER", 1, 0],
  ["requested_by", "TEXT", 1, 0],
  ["requested_via", "TEXT", 1, 0],
  ["requested_at", "TEXT", 1, 0],
  ["settled_at", "TEXT", 0, 0],
  ["settlement", "TEXT", 0, 0],
  ["resumed_at", "TEXT", 0, 0],
  ["resumed_by", "TEXT", 0, 0],
  ["resumed_via", "TEXT", 0, 0],
];

const VIA_V192 = "IN ('cli','web','telegram','slack','discord','teams','phone')";
const SUPERSEDED_V206 = "IN ('scope-changed','cancelled','contestant')";

const canonicalSql = (sql: string): string =>
  sql.replace(/IF NOT EXISTS\s+/gi, "").replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").replace(/;$/, "").trim();

const EXPECTED_DECISION_OBJECTS: ReadonlyMap<string, string> = new Map(
  [...DECISION_V206_INDEXES_SQL, ...DECISION_V206_TRIGGERS_SQL].map(sql => [
    /(?:INDEX|TRIGGER)\s+([a-z0-9_]+)/i.exec(sql)![1]!,
    canonicalSql(sql),
  ]),
);

const EXPECTED_DIRTY_TRIGGERS: ReadonlyMap<string, string> = new Map(
  V206_ENGINE_DIRTY_TRIGGERS.map(sql => [
    /CREATE TRIGGER\s+([a-z0-9_]+)/i.exec(sql)![1]!,
    canonicalSql(sql),
  ]),
);

function tableExists(db: Database, name: string): boolean {
  return db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function columnsOf(db: Database, table: string): Column[] {
  const rows = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: unknown; type: unknown; notnull: unknown; pk: unknown }[];
  return rows.map(r => [String(r.name), String(r.type), Number(r.notnull), Number(r.pk)] as const);
}

function shapeOf(cols: readonly Column[]): string {
  return cols.map(c => c.join(":")).join("|");
}

function hasColumn(db: Database, table: string, column: string): boolean {
  return columnsOf(db, table).some(([name]) => name === column);
}

/** Whether the database carries v206's exact decision cleanup and coexistence triggers (null = valid). */
export function engineTriggersShapeProblem(db: Database): string | null {
  const decisionSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision'").get()?.["sql"] ?? "");
  if (decisionSql.split(VIA_V192).length - 1 !== 1) return "the decision table's phone via check is missing";
  if (!decisionSql.includes(SUPERSEDED_V206)) return "the decision table's widened superseded_reason check is missing";
  if (shapeOf(columnsOf(db, "decision")) !== shapeOf(DECISION_V206_COLUMNS)) return "the decision table has an unknown shape";
  const stopSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'run_stop'").get()?.["sql"] ?? "");
  if (stopSql.split(VIA_V192).length - 1 !== 2) return "the run_stop table's phone via check is missing";
  if (shapeOf(columnsOf(db, "run_stop")) !== shapeOf(RUN_STOP_V192_COLUMNS)) return "the run_stop table has an unknown shape";
  if (db.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type = 'index' AND name = 'run_stop_by_task'").get() === undefined) {
    return "the run_stop_by_task index is missing";
  }

  for (const [name, expected] of EXPECTED_DECISION_OBJECTS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND name = ?").get(name);
    if (found === undefined || found["sql"] === null) return `the ${name} index or trigger is missing`;
    if (canonicalSql(String(found["sql"])) !== expected) return `the ${name} index or trigger has an unknown shape`;
  }

  for (const [name, expected] of EXPECTED_DIRTY_TRIGGERS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
    if (found === undefined || found["sql"] === null) return `the ${name} trigger is missing`;
    if (canonicalSql(String(found["sql"])) !== expected) return `the ${name} trigger has an unknown shape`;
  }

  return null;
}

function rebuildDecisionV206(db: Database): void {
  const sequenceBefore = tableExists(db, "sqlite_sequence")
    ? (db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY rowid").all() as { name: string; seq: number | bigint }[])
    : [];
  const hadContestant = hasColumn(db, "decision", "contestant");
  const temp = "decision_v206";
  const tempSql = DECISION_V206_CREATE_SQL.replace(/^CREATE TABLE "decision"/, `CREATE TABLE "${temp}"`);
  db.exec(`DROP TABLE IF EXISTS "${temp}"`);
  db.exec(tempSql);
  const supersededExpr = hadContestant
    ? "COALESCE(superseded_reason, CASE WHEN contestant IS NOT NULL THEN 'contestant' ELSE NULL END)"
    : "superseded_reason";
  db.exec(`INSERT INTO "${temp}" (
    id, run, urgency, state, recap, question, options, recommendation,
    assignee, deadline, created_at, answered_at, answered_by, answered_via,
    choice, note, superseded_reason
  ) SELECT
    id, run, urgency, state, recap, question, options, recommendation,
    assignee, deadline, created_at, answered_at, answered_by, answered_via,
    choice, note, ${supersededExpr}
  FROM "decision"`);
  db.exec('DROP TABLE "decision"');
  db.exec(`ALTER TABLE "${temp}" RENAME TO "decision"`);
  if (sequenceBefore.some(item => item.name === "decision")) {
    db.exec("DELETE FROM sqlite_sequence");
    const restore = db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)");
    for (const item of sequenceBefore) restore.run(item.name, typeof item.seq === "bigint" ? item.seq : BigInt(item.seq));
  } else if (tableExists(db, "sqlite_sequence")) {
    db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run("decision");
  }
  for (const ddl of DECISION_V206_INDEXES_SQL) db.exec(ddl);
  for (const ddl of DECISION_V206_TRIGGERS_SQL) db.exec(ddl);
  const broken = db.prepare("PRAGMA foreign_key_check").all();
  if (broken.length > 0) throw new Error("foreign keys did not survive the v206 decision rebuild");
}

/** Runs inside openStore's IMMEDIATE migration transaction with foreign_keys OFF. Idempotent on resume. */
export function adoptEngineTriggersSchema(db: Database): void {
  if (engineTriggersShapeProblem(db) === null) return;

  const decisionSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'decision'").get()?.["sql"] ?? "");
  const needDecisionRebuild =
    shapeOf(columnsOf(db, "decision")) !== shapeOf(DECISION_V206_COLUMNS)
    || !decisionSql.includes(SUPERSEDED_V206);
  if (needDecisionRebuild) {
    rebuildDecisionV206(db);
  } else {
    for (const ddl of DECISION_V206_INDEXES_SQL) {
      const name = /INDEX\s+([a-z0-9_]+)/i.exec(ddl)![1]!;
      const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
      if (found === undefined || canonicalSql(String(found["sql"] ?? "")) !== canonicalSql(ddl)) {
        db.exec(`DROP INDEX IF EXISTS "${name}"`);
        db.exec(ddl);
      }
    }
    for (const ddl of DECISION_V206_TRIGGERS_SQL) {
      const name = /TRIGGER\s+([a-z0-9_]+)/i.exec(ddl)![1]!;
      const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
      if (found === undefined || canonicalSql(String(found["sql"] ?? "")) !== canonicalSql(ddl)) {
        db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
        db.exec(ddl);
      }
    }
  }

  for (const ddl of V206_ENGINE_DIRTY_TRIGGERS) {
    const name = /CREATE TRIGGER\s+([a-z0-9_]+)/i.exec(ddl)![1]!;
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
    if (found === undefined || canonicalSql(String(found["sql"] ?? "")) !== canonicalSql(ddl)) {
      db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
      db.exec(ddl);
    }
  }
}
