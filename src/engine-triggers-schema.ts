/**
 * v206 (Slice 1): Coexistence invalidation triggers (`engine_dirty_*`), strictly additive.
 *
 * Installs all 34 audited `engine_dirty_*` coexistence triggers covering every dispatch/gate source table
 * so `toolroll-engine` maintains `task_dispatch_state` incrementally while TS still owns domain writes.
 *
 * Bounded queue without silent drops: each trigger checks the O(1) B-tree span `MAX(seq) - MIN(seq) < 50000`.
 * When the span reaches the cap (e.g. heavy offline CLI writes), the trigger stops appending to `engine_dirty`
 * and atomically increments `housekeeping_cursor('engine-dirty:overflow')` so the engine runs a snapshot-consistent
 * full rebuild (and never silently drops a task or gate invalidation).
 *
 * Strictly additive so 0.9.151's update rehearsal passes; deferred `decision` column cleanup is tracked in
 * docs/plans/deferred-schema-cleanup.md.
 */
import type { Database } from "./store.js";

export const V206_STEPS = Object.freeze(["engine-triggers"] as const);
export const ENGINE_DIRTY_SPAN_CAP = 50000;
export const ENGINE_DIRTY_OVERFLOW_KEY = "engine-dirty:overflow";

const NOW_ISO = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const UNDER_CAP = `COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) < ${ENGINE_DIRTY_SPAN_CAP}`;
const AT_OR_OVER_CAP = `COALESCE((SELECT MAX(seq) - MIN(seq) FROM engine_dirty), 0) >= ${ENGINE_DIRTY_SPAN_CAP}`;

function dirtyInsert(kind: "task" | "task_id" | "blocker_task" | "gate", keyExpr: string, extraWhere?: string): string {
  const overCond = extraWhere === undefined ? AT_OR_OVER_CAP : `(${extraWhere}) AND ${AT_OR_OVER_CAP}`;
  const underCond = extraWhere === undefined ? UNDER_CAP : `(${extraWhere}) AND ${UNDER_CAP}`;
  return [
    `INSERT INTO housekeeping_cursor(key,value,updated_at) SELECT '${ENGINE_DIRTY_OVERFLOW_KEY}','1',${NOW_ISO} WHERE ${overCond} ON CONFLICT(key) DO UPDATE SET value=CAST(CAST(housekeeping_cursor.value AS INTEGER)+1 AS TEXT),updated_at=excluded.updated_at;`,
    `INSERT INTO engine_dirty(kind,key_id,created_at) SELECT '${kind}',${keyExpr},${NOW_ISO} WHERE ${underCond};`,
  ].join(" ");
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
  ...gateTriggers("phase_config", "phase_config", ["provider", "model", "effort"]),
  ...gateTriggers("phase_tier_config", "phase_config", ["provider", "model", "effort"]),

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

const canonicalSql = (sql: string): string =>
  sql.replace(/IF NOT EXISTS\s+/gi, "").replace(/\s+/g, " ").replace(/\s*([(),;])\s*/g, "$1").replace(/;$/, "").trim();

const EXPECTED_DIRTY_TRIGGERS: ReadonlyMap<string, string> = new Map(
  V206_ENGINE_DIRTY_TRIGGERS.map(sql => [
    /CREATE TRIGGER\s+([a-z0-9_]+)/i.exec(sql)![1]!,
    canonicalSql(sql),
  ]),
);

/** Whether the database carries v206's exact coexistence triggers (null = valid). */
export function engineTriggersShapeProblem(db: Database): string | null {
  for (const [name, expected] of EXPECTED_DIRTY_TRIGGERS) {
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
    if (found === undefined || found["sql"] === null) return `the ${name} trigger is missing`;
    if (canonicalSql(String(found["sql"])) !== expected) return `the ${name} trigger has an unknown shape`;
  }
  return null;
}

/** Runs inside openStore's IMMEDIATE migration transaction. Strictly additive and idempotent on resume. */
export function adoptEngineTriggersSchema(db: Database): void {
  if (engineTriggersShapeProblem(db) === null) return;
  for (const ddl of V206_ENGINE_DIRTY_TRIGGERS) {
    const name = /CREATE TRIGGER\s+([a-z0-9_]+)/i.exec(ddl)![1]!;
    const found = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(name);
    if (found === undefined || canonicalSql(String(found["sql"] ?? "")) !== canonicalSql(ddl)) {
      db.exec(`DROP TRIGGER IF EXISTS "${name}"`);
      db.exec(ddl);
    }
  }
}
