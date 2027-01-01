import { V197_SKILL_BUNDLE_DDL } from "./plugin-bundles-schema.js";
import { V198_ACP_CHECK_REQUEST_DDL } from "./acp-check-repo-schema.js";
import { V200_PROVIDER_LIMIT_SAMPLE_DDL, V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL } from "./limit-sample-schema.js";
import { V199_OWNER_MODE_DDL, V199_PENDING_LOCAL_LAND_DDL, V199_PROJECT_NETWORK_DDL } from "./fast-owner-schema.js";
import { V205_ALL_ADDED_DDL } from "./engine-schema.js";
import { V206_ENGINE_DIRTY_TRIGGERS } from "./engine-triggers-schema.js";
import { V209_TASK_AGENT_COLUMNS } from "./task-agents-schema.js";
import { V210_ALL_ADDED_DDL } from "./lead-step-schema.js";
import { V212_ALL_ADDED_DDL, V212_FINDING_COLUMNS, V212_PASS_KIND_COLUMN, V212_REVIEW_INDEXES } from "./review-loop-schema.js";
import { V213_ALL_ADDED_DDL } from "./roadmap-schema.js";
import { V214_IDLE_CHECK, V214_LOW_DISK_COLUMN } from "./storage-policy-schema.js";
import { V229_PASSKEY_CHALLENGES_KIND_CHECK } from "./update-passkey-schema.js";
import { V216_LANDED_CLEANUP_DDL, V216_LANDED_CLEANUP_TASK_INDEX_DDL, V216_TASK_EDGE_DDL, V216_WAIT_UNTIL_LANDED_TRIGGERS } from "./wait-until-landed-schema.js";
import { V217_ALL_ADDED_DDL } from "./dispatch-skip-schema.js";
import { V218_ALL_ADDED_DDL } from "./review-check-schema.js";
import { V219_CREDENTIAL_KIND_CHECK } from "./grok-credential-schema.js";
import { V213_ROADMAP_ITEM_TASK_RELATION_CHECK, V220_ROADMAP_ITEM_TASK_RELATION_CHECK, V220_TASK_ARCHIVE_DDL } from "./move-to-roadmap-schema.js";
import { V225_TABLES, V225_INDEXES } from "./computer-use/schema.js";
import { V229_TABLES } from "./terminal-schema.js";
import { V231_LEDGER_RUN_INDEX_DDL, V241_DDL } from "./query-index-schema.js";
import { V232_ALL_ADDED_DDL, V232_LEAD_THREAD_COLUMNS } from "./lead-thread-summary-schema.js";
import { V240_DDL } from "./crew/schema.js";
import { V238_DDL } from "./lead-pages-schema.js";
import { V237_DDL } from "./turbo-schema.js";
import { V236_EFFORT_COLUMN } from "./phase-effort-schema.js";
import { V234_LIVE_COLUMN, V234_WORK_COLUMN } from "./lead-work-schema.js";
import { V233_ALL_ADDED_DDL, V233_SESSION_COLUMN } from "./web-login-passkey-schema.js";
import { V228_LIST_DDL } from "./list-preference-schema.js";
import { V224_APPEARANCE_DDL } from "./appearance-schema.js";
import { V226_ALL_ADDED_DDL } from "./chat-timeline-schema.js";
import { V223_ALL_ADDED_DDL } from "./library-schema.js";
import { V221_ALL_ADDED_DDL } from "./plan-committee-schema.js";
import { createHash } from "node:crypto";
import { V195_ACP_PROVIDER_CHECK } from "./acp-providers-schema.js";
import { V196_CHAT_CHECK, V196_CHAT_CONFIG_DDL, V196_DIRECT_CHAT_CHECK, V196_DIRECT_CHAT_CUSTODY_DDL, V196_DIRECT_CHAT_SPEND_DDL, V196_DIRECT_CHAT_TOOLS_DDL, V196_PI_IMPORT_DDL, V196_PROVIDER_CHECK } from "./every-agent-schema.js";
import type { Database } from "./store.js";

/**
 * Schema v203: the baseline database shape for a new installation — every live
 * table, index, and trigger (374 user tables) plus deterministic singleton seed
 * rows. Databases at v190..v196 upgrade in place; older databases (< v190) are
 * refused before any DDL (update through v0.9.131 first). The provider CHECKs
 * come from acp-providers-schema.ts and every-agent-schema.ts, the lists the
 * v195 and v196 migrations widen to.
 */
export const BASELINE_SCHEMA_VERSION = 243;

export const V243_COLUMNS = [
  "avatar_shape TEXT NOT NULL DEFAULT 'arch' CHECK(avatar_shape IN ('arch','shield','clover','capsule','cloud','hex','starburst','sparkle'))",
  "avatar_color TEXT NOT NULL DEFAULT 'lead' CHECK(avatar_color IN ('lead','codex','claude','gemini','blue','berry','slate','teal'))",
  "avatar_accessory TEXT NOT NULL DEFAULT 'none' CHECK(avatar_accessory IN ('none','visor','star','headphones','glasses','sprout','wrench'))",
  "domain_summary TEXT NOT NULL DEFAULT '' CHECK(length(domain_summary) <= 160)",
] as const;

/** The sha256 of `schemaShape` over a database BASELINE_SCHEMA creates. */
export const BASELINE_SHAPE_SHA256 = "063b828ad1b275258c2baa521d38c95149ff5e8689422714104aab860cf086d1";

/** Every schema object, as SQLite keeps it (type, name, table and text), in one deterministic order, hashed. */
export function schemaShape(db: Database): string {
  const rows = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all();
  return createHash("sha256").update(rows.map(row => JSON.stringify([row["type"], row["name"], row["tbl_name"], row["sql"]])).join("\n")).digest("hex");
}

export const V230_COLUMNS = [
  "plan_json TEXT", "plan_at TEXT", "step_text TEXT", "step_at TEXT", "intent_text TEXT", "intent_at TEXT",
  "live_offset INTEGER", "live_cursor TEXT", "blocked_on TEXT", "intent_item INTEGER",
] as const;

export const BASELINE_SCHEMA = [
`
CREATE TABLE schema_version (
  version INTEGER NOT NULL
);
CREATE TABLE service_cursor (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL CHECK (value >= 0),
  updated_at TEXT NOT NULL
);
CREATE TABLE task (
  id         TEXT PRIMARY KEY,
  title      TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('queued','running','done','failed','cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  priority   INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE queue_state (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  revision INTEGER NOT NULL DEFAULT 0
);
${V216_TASK_EDGE_DDL};
CREATE TABLE task_ref (
  id                      INTEGER PRIMARY KEY AUTOINCREMENT,
  backend                 TEXT NOT NULL,
  external_id             TEXT NOT NULL,
  -- Which repository the work belongs to, when that is known. Capabilities
  -- are repo-scoped, so a gap can only count the tasks it blocks if tasks
  -- say where they live. NULL is honest for a task nobody has placed yet —
  -- it dispatches anywhere, and no gap claims it.
  repo                    TEXT,
  -- The worker this task is reserved for (v19); NULL = any free worker.
  assigned_runner         TEXT,
  zones                   TEXT NOT NULL DEFAULT '[]',
  capability_requirements TEXT NOT NULL DEFAULT '[]',
  park_rate               REAL NOT NULL DEFAULT 0,
  origin                  TEXT NOT NULL DEFAULT 'theirs',
  -- Planning mode (v7): 'requested' dispatches a planner before any scope
  -- is approved; 'drafted' means a proposed scope + plan document await the
  -- operator. NULL is the ordinary task that never asked for a plan.
  plan                    TEXT CHECK (plan IN ('requested','drafted')),
  -- Planning failures count separately from build strikes: a planner that
  -- cannot finish must never spend the builder's three attempts.
  plan_strikes            INTEGER NOT NULL DEFAULT 0,
  -- The standing order this task is an instance of, when it is one (v8).
  -- Ordinary one-off work carries NULL; the board uses this to keep
  -- instances in their track row instead of the main lanes.
  routine_id              INTEGER,
  -- The pinned agent (v9): which provider/model this task's builds run on,
  -- stamped by the routine fire transaction (digest-authoritative) — a
  -- runtime flag never overrides a pin. NULL = resolve from config.
  agent_provider          TEXT,
  agent_model             TEXT,
  -- Per-task unattended permission override (v37). NULL inherits the
  -- installation default when a scope is next filed; approvals bind the
  -- resulting concrete profile, never this mutable preference.
  permission_mode         TEXT CHECK (permission_mode IN ('auto','bypassPermissions')),
  -- Per-task quality override (v41). NULL inherits the installation
  -- default when the next scope is filed; the scope stores the concrete
  -- signed choice.
  quality_mode            TEXT CHECK (quality_mode IN ('default','strict')),
  -- Per-task declared risk (v47, phase routing). NULL reads as routine
  -- when the next scope is filed; the scope stores the signed level.
  risk_level              TEXT CHECK (risk_level IN ('routine','elevated','high')),
  -- An approver's explicit per-phase route overrides (v47): a JSON list of
  -- {phase, provider, model, by, at}, at most one per phase. Read when the
  -- next scope is filed; the sealed route records what applied.
  route_overrides_json    TEXT,
  -- A revision task (M6.8): which task's reviewed run it revises, and the
  -- immutable brief artifact carrying the exact comment batch. Every
  -- revision requires its own approval; nothing is inherited.
  revision_of             TEXT,
  revision_brief_artifact INTEGER REFERENCES artifact(id),
  -- Immutable provenance (v12): which door filed this work — 'cli',
  -- 'console', 'intake', 'template:<name>', 'revision'. Stamped once at
  -- filing, never updated; NULL is history from before the column existed.
  filed_via               TEXT,
  -- The coordinator that filed this task (v31, MCP gateway): the
  -- AUTHORITATIVE linkage — written only by the branded coordinator door,
  -- joined by exact cid, never parsed out of filed_via (which stays
  -- display-only). NULL is every other filer.
  coordinator_cid         TEXT REFERENCES credential(id),
  -- The deliverable (v34, scout tasks): 'branch' is every task until now;
  -- 'report' dispatches a scout — a read-only session whose whole output
  -- is one report artifact. Stamped at filing, never rewritten.
  deliverable             TEXT NOT NULL DEFAULT 'branch' CHECK (deliverable IN ('branch','report')), strikes INTEGER NOT NULL DEFAULT 0, plan_provider TEXT, plan_model TEXT, filed_by TEXT, filed_by_kind TEXT, auth_wait_pause INTEGER REFERENCES provider_auth_pause(id), size TEXT CHECK (size IN ('small','medium','large')), size_risky INTEGER CHECK (size_risky IN (0, 1)), size_source TEXT CHECK (size_source IN ('classifier','heuristic','person')), size_reason TEXT, route_tier TEXT, planning_generation INTEGER NOT NULL DEFAULT 0, revision_origin TEXT CHECK (revision_origin IS NULL OR revision_origin IN ('person','automatic-review','flow','lead','machine')), fast_start_at TEXT, fast_start_until TEXT, size_by TEXT, ${V209_TASK_AGENT_COLUMNS.join(", ")},
  UNIQUE (backend, external_id)
);
CREATE TABLE coordinator_event (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  cid        TEXT NOT NULL REFERENCES credential(id),
  kind       TEXT NOT NULL CHECK (kind IN ('filed','dismissed','revoked')),
  task_id    TEXT,
  detail     TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE mcp_idempotency (
  cid            TEXT NOT NULL REFERENCES credential(id),
  key            TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  task_id        TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (cid, key)
);
CREATE TABLE run_route (
  run          INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  route_digest TEXT NOT NULL,
  phase        TEXT NOT NULL CHECK (phase IN ('plan','build','repair','review')),
  provider     TEXT NOT NULL,
  model        TEXT,
  chosen       TEXT NOT NULL CHECK (chosen IN ('recommended','override','pinned','legacy','fallback')),
  stamped_at   TEXT NOT NULL
);
CREATE TABLE installation_fact (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE execution_slot (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  runner        TEXT NOT NULL,
  state         TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','running','released')),
  run           INTEGER REFERENCES run(id),
  contestant    INTEGER,
  incarnation   TEXT,
  process_group INTEGER,
  reserved_at   TEXT NOT NULL,
  running_at    TEXT,
  released_at   TEXT
);
CREATE INDEX execution_slot_live ON execution_slot (runner, state);
CREATE TABLE ceremony_nonce (
  hash        TEXT PRIMARY KEY,
  approver    TEXT NOT NULL,
  subject     TEXT NOT NULL,
  subject_id  INTEGER NOT NULL,
  digest      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX ceremony_nonce_expiry ON ceremony_nonce (expires_at);
CREATE TABLE spend_defaults (
  id                       INTEGER PRIMARY KEY CHECK (id = 1),
  build_per_run_microusd   INTEGER,
  race_per_agent_microusd  INTEGER,
  race_total_microusd      INTEGER,
  -- How many agents compete by default (v16, operator request). Applies
  -- only where a filing names ONE agent and no explicit count — an
  -- explicit list or count always wins, and the race digest binds the
  -- actual lineup either way.
  race_agents              INTEGER CHECK (race_agents BETWEEN 2 AND 4),
  updated_at               TEXT NOT NULL,
  updated_by               TEXT NOT NULL
);
CREATE TABLE permission_default (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  mode       TEXT NOT NULL CHECK (mode IN ('auto','bypassPermissions')),
  updated_at TEXT,
  updated_by TEXT
);
CREATE TABLE quality_default (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  mode       TEXT NOT NULL CHECK (mode IN ('default','strict')),
  updated_at TEXT,
  updated_by TEXT
);
${V196_CHAT_CONFIG_DDL};
CREATE TABLE chat_turn (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  approver          TEXT NOT NULL,
  -- Domain-separated sha256 over provider+key, full hex — a stable,
  -- non-secret accounting identity (128+ bits per change 6).
  credential_key    TEXT NOT NULL,
  provider          TEXT NOT NULL CHECK (${V196_CHAT_CHECK}),
  model             TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('queued','running','answered','failed')),
  -- Terminal transitions are generation-checked CAS: a late response
  -- cannot resurrect a swept row (change 5).
  generation        INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  started_at        TEXT,
  deadline_at       TEXT,
  finished_at       TEXT,
  tokens_in         INTEGER,
  tokens_out        INTEGER,
  reserved_microusd INTEGER NOT NULL,
  settled_microusd  INTEGER,
  failure_reason    TEXT CHECK (failure_reason IN
    ('provider-error','timeout','over-budget','malformed-reply','secret-refused','crashed','over-cap','unknown-spend')),
  unknown_spend     INTEGER NOT NULL DEFAULT 0,
  acknowledged_at   TEXT,
  acknowledged_by   TEXT,
  reply_bytes       INTEGER,
  candidate_count   INTEGER,
  kind              TEXT NOT NULL DEFAULT 'chat',
  mate_turn         INTEGER
, cache_read_tokens INTEGER CHECK (cache_read_tokens IS NULL OR cache_read_tokens >= 0), cache_write_tokens INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0), model_reported TEXT, provider_turns INTEGER CHECK (provider_turns IS NULL OR provider_turns >= 0), reported_cost_usd REAL CHECK (reported_cost_usd IS NULL OR reported_cost_usd >= 0), billing_reported TEXT CHECK (billing_reported IS NULL OR billing_reported IN ('subscription','api-key')), tools TEXT, failure_detail TEXT CHECK (failure_detail IS NULL OR failure_detail IN ('not-installed','sign-in','refused','lost','timeout-silent','timeout-output')));
CREATE INDEX chat_turn_credential ON chat_turn (credential_key, created_at);
CREATE INDEX chat_turn_approver ON chat_turn (approver, created_at);
CREATE TABLE "lead_session" (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  approver            TEXT NOT NULL,
  approver_generation INTEGER NOT NULL,
  credential_key      TEXT NOT NULL,
  ceiling_microusd    INTEGER NOT NULL,
  spent_microusd      INTEGER NOT NULL DEFAULT 0,
  ceiling_digest      TEXT NOT NULL,
  terms_digest        TEXT NOT NULL,
  minted_at           TEXT NOT NULL,
  ended_at            TEXT,
  ended_by            TEXT
);
CREATE TABLE "lead_thread" (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  approver       TEXT NOT NULL,
  ceiling_digest TEXT NOT NULL,
  opened_at      TEXT NOT NULL,
  last_turn_at   TEXT,
  closed_at      TEXT,
  scope_kind     TEXT NOT NULL DEFAULT 'lead' CHECK (scope_kind IN ('lead','project','task')),
  scope_key      TEXT
, ${V232_LEAD_THREAD_COLUMNS.join(", ")});
CREATE TABLE "lead_message" (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  thread     INTEGER NOT NULL REFERENCES "lead_thread"(id) ON DELETE CASCADE,
  turn       INTEGER,
  role       TEXT NOT NULL CHECK (role IN ('operator','assistant')),
  text       TEXT NOT NULL,
  activity   TEXT,
  created_at TEXT NOT NULL
, pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0, 1)), ${V234_WORK_COLUMN});
CREATE TABLE chat_focus (
  surface    TEXT NOT NULL,
  binding    INTEGER NOT NULL,
  task       TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (surface, binding)
);
CREATE TABLE flow (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  name            TEXT NOT NULL,
  definition_json TEXT NOT NULL,
  revision        INTEGER NOT NULL DEFAULT 1,
  state           TEXT NOT NULL CHECK (state IN ('active','archived')),
  created_by      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  owner           TEXT
, fence_policy INTEGER);
CREATE TABLE flow_card (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  flow         INTEGER NOT NULL REFERENCES flow(id),
  title        TEXT NOT NULL,
  description  TEXT,
  stage        TEXT NOT NULL,
  entry        INTEGER NOT NULL DEFAULT 1,
  state        TEXT NOT NULL CHECK (state IN ('active','done','cancelled')),
  task         TEXT,
  primary_task TEXT,
  note         TEXT,
  waiting      TEXT,
  outputs_json TEXT NOT NULL DEFAULT '{}',
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  source_json  TEXT,
  owner        TEXT
, created_kind TEXT CHECK (created_kind IN ('person','automation')));
CREATE INDEX flow_card_live ON flow_card (flow, state);
CREATE TABLE flow_event (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  card       INTEGER NOT NULL REFERENCES flow_card(id),
  from_stage TEXT,
  to_stage   TEXT NOT NULL,
  outcome    TEXT NOT NULL CHECK (outcome IN ('created','ok','fail','moved','approved','sent-back','cancelled')),
  actor      TEXT NOT NULL,
  note       TEXT,
  at         TEXT NOT NULL
, authority TEXT);
CREATE INDEX flow_event_card ON flow_event (card, id);
CREATE TABLE flow_trigger (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  flow         INTEGER NOT NULL REFERENCES flow(id),
  kind         TEXT NOT NULL CHECK (kind IN ('button','schedule','github','linear','flow','webhook','email','chat')),
  config_json  TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('active','paused','removed')),
  hook_hash    TEXT UNIQUE,
  cursor       TEXT,
  next_at      TEXT,
  last_at      TEXT,
  last_outcome TEXT,
  failures     INTEGER NOT NULL DEFAULT 0,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
, hook_credential TEXT NOT NULL DEFAULT 'legacy', dropped_count INTEGER NOT NULL DEFAULT 0, dropped_since TEXT, limit_noted_at TEXT);
CREATE INDEX flow_trigger_live ON flow_trigger (flow, state);
CREATE TABLE flow_card_watcher (
  card     INTEGER NOT NULL REFERENCES flow_card(id),
  name     TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (card, name)
);
CREATE TABLE flow_comment (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  card          INTEGER NOT NULL REFERENCES flow_card(id),
  kind          TEXT NOT NULL CHECK (kind IN ('comment','owner')),
  author        TEXT NOT NULL,
  body          TEXT NOT NULL,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  at            TEXT NOT NULL
);
CREATE INDEX flow_comment_card ON flow_comment (card, id);
CREATE TABLE flow_script (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  name            TEXT NOT NULL,
  about           TEXT NOT NULL,
  body            TEXT NOT NULL,
  timeout_minutes INTEGER NOT NULL,
  version         INTEGER NOT NULL,
  digest          TEXT NOT NULL,
  saved_by        TEXT NOT NULL,
  saved_at        TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('active','removed')),
  language        TEXT NOT NULL DEFAULT 'shell',
  file            TEXT
, held TEXT);
CREATE UNIQUE INDEX flow_script_live ON flow_script (repo, name) WHERE state = 'active';`,
`CREATE TABLE flow_step_run (
  card           INTEGER NOT NULL REFERENCES flow_card(id),
  entry          INTEGER NOT NULL,
  stage          TEXT NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('check','update','sort','draft','request','email','tool','subagent')),
  script         TEXT,
  script_version INTEGER,
  state          TEXT NOT NULL CHECK (state IN ('running','passed','failed','waiting')),
  attempts       INTEGER NOT NULL DEFAULT 0,
  next_at        TEXT,
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  duration_ms    INTEGER,
  exit_code      INTEGER,
  result         TEXT,
  log            TEXT,
  decision_json  TEXT,
  PRIMARY KEY (card, entry)
);
CREATE INDEX flow_step_run_recent ON flow_step_run (started_at);
CREATE TABLE flow_trigger_event (
  trigger    INTEGER NOT NULL REFERENCES flow_trigger(id),
  key        TEXT NOT NULL,
  card       INTEGER REFERENCES flow_card(id),
  note       TEXT,
  at         TEXT NOT NULL, task TEXT, state TEXT CHECK (state IN ('accepted','skipped','held','ignored')), accepted_at TEXT, item_json TEXT, on_time INTEGER NOT NULL DEFAULT 0, ran_script TEXT,
  PRIMARY KEY (trigger, key)
);
CREATE TABLE flow_mail (
  message_id TEXT PRIMARY KEY,
  card       INTEGER NOT NULL REFERENCES flow_card(id),
  direction  TEXT NOT NULL CHECK (direction IN ('sent','received')),
  address    TEXT NOT NULL,
  at         TEXT NOT NULL
);
CREATE INDEX flow_mail_card ON flow_mail (card, at);
CREATE TABLE "subagent" (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  repo         TEXT NOT NULL,
  handle       TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('active','paused','removed')),
  version      INTEGER NOT NULL,
  soul         TEXT NOT NULL,
  model        TEXT,
  daily_turns  INTEGER NOT NULL DEFAULT 200,
  manager      TEXT NOT NULL,
  created_by   TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  updated_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  summary_at   TEXT,
  desk_flow    INTEGER REFERENCES flow(id),
  weekly_at    TEXT
, authority_generation INTEGER NOT NULL DEFAULT 0 CHECK (authority_generation >= 0), codex_backup_model TEXT);
CREATE TABLE "subagent_version" (
  "subagent"   INTEGER NOT NULL REFERENCES "subagent"(id),
  version    INTEGER NOT NULL,
  soul       TEXT NOT NULL,
  saved_by   TEXT NOT NULL,
  saved_at   TEXT NOT NULL,
  PRIMARY KEY ("subagent", version)
);
CREATE TABLE "subagent_event" (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  "subagent"    INTEGER NOT NULL REFERENCES "subagent"(id),
  card        INTEGER REFERENCES flow_card(id),
  entry       INTEGER,
  kind        TEXT NOT NULL CHECK (kind IN ('decided','handled','handed','asked','answered','note','paused','resumed','summary','failed')),
  said        TEXT NOT NULL,
  detail_json TEXT,
  by          TEXT,
  at          TEXT NOT NULL
);
CREATE TABLE "subagent_question" (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  "subagent"      INTEGER NOT NULL REFERENCES "subagent"(id),
  card          INTEGER NOT NULL REFERENCES flow_card(id),
  entry         INTEGER NOT NULL,
  question      TEXT NOT NULL,
  options_json  TEXT NOT NULL,
  asked_of      TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('open','answered','dropped')),
  choice        TEXT,
  answer        TEXT,
  answered_by   TEXT,
  answered_via  TEXT,
  answered_at   TEXT,
  created_at    TEXT NOT NULL,
  tool_call     INTEGER REFERENCES "subagent_call"(id),
  suggestion    INTEGER REFERENCES "subagent_suggestion"(id)
);
CREATE TABLE "subagent_tool" (
  "subagent"     INTEGER NOT NULL REFERENCES "subagent"(id),
  tool         TEXT NOT NULL,
  actions_json TEXT NOT NULL,
  rules_json   TEXT NOT NULL,
  listed_at    TEXT,
  updated_by   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  PRIMARY KEY ("subagent", tool)
);
CREATE TABLE "subagent_call" (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  "subagent"    INTEGER NOT NULL REFERENCES "subagent"(id),
  card        INTEGER NOT NULL REFERENCES flow_card(id),
  entry       INTEGER NOT NULL,
  tool        TEXT NOT NULL,
  action      TEXT NOT NULL,
  input_json  TEXT NOT NULL,
  rule        TEXT NOT NULL CHECK (rule IN ('free','ask','never')),
  why         TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('asked','approved','denied','refused','running','done','failed')),
  result      TEXT,
  decided_by  TEXT,
  decided_at  TEXT,
  created_at  TEXT NOT NULL,
  done_at     TEXT,
  undo_of     INTEGER REFERENCES "subagent_call"(id),
  undone_by   TEXT,
  undone_at   TEXT
);
CREATE TABLE "subagent_turn" (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  "subagent"    INTEGER NOT NULL REFERENCES "subagent"(id),
  card        INTEGER REFERENCES flow_card(id),
  model       TEXT NOT NULL,
  ok          INTEGER NOT NULL,
  ms          INTEGER NOT NULL,
  cost_usd    REAL,
  tokens_in   INTEGER,
  tokens_out  INTEGER,
  at          TEXT NOT NULL
, billing TEXT, provider TEXT NOT NULL DEFAULT 'claude' CHECK (provider IN ('claude','codex')), card_entry INTEGER, model_reported TEXT, backup_of INTEGER REFERENCES subagent_turn(id), authority_generation INTEGER NOT NULL DEFAULT 0 CHECK (authority_generation >= 0), counted_attempt INTEGER NOT NULL DEFAULT 0 CHECK (counted_attempt IN (0,1)), failure_kind TEXT CHECK (failure_kind IN ('usage-limit','unavailable')), pending INTEGER NOT NULL DEFAULT 0 CHECK (pending IN (0,1)));
CREATE TABLE "subagent_memory" (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  "subagent"    INTEGER NOT NULL REFERENCES "subagent"(id),
  text        TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('subagent','person')),
  card        INTEGER REFERENCES flow_card(id),
  state       TEXT NOT NULL CHECK (state IN ('active','forgotten')),
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  used_at     TEXT
);
CREATE TABLE "subagent_suggestion" (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  "subagent"      INTEGER NOT NULL REFERENCES "subagent"(id),
  tool          TEXT NOT NULL,
  action        TEXT NOT NULL,
  rule_json     TEXT NOT NULL,
  was_json      TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  said          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('open','accepted','dismissed','stale')),
  decided_by    TEXT,
  decided_at    TEXT,
  created_at    TEXT NOT NULL
);
CREATE TABLE flow_mail_watch (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  cursor       TEXT,
  next_at      TEXT,
  failures     INTEGER NOT NULL DEFAULT 0,
  last_outcome TEXT,
  updated_at   TEXT
);
CREATE TABLE project_tool (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  repo           TEXT NOT NULL,
  name           TEXT NOT NULL,
  spec_json      TEXT NOT NULL,
  digest         TEXT NOT NULL,
  source         TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('active','removed')),
  created_at     TEXT NOT NULL,
  created_by     TEXT NOT NULL,
  removed_at     TEXT,
  removed_by     TEXT,
  last_test_json TEXT
);
CREATE UNIQUE INDEX project_tool_live ON project_tool (repo, name) WHERE state = 'active';
CREATE TABLE tool_seal (
  task            TEXT NOT NULL,
  approved_digest TEXT NOT NULL,
  tools_json      TEXT NOT NULL,
  sealed_at       TEXT NOT NULL,
  PRIMARY KEY (task, approved_digest)
);
CREATE TABLE run_tool (
  run        INTEGER PRIMARY KEY,
  tools_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE "lead_proposal" (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  thread         INTEGER NOT NULL REFERENCES "lead_thread"(id) ON DELETE CASCADE,
  turn           INTEGER NOT NULL,
  kind           TEXT NOT NULL CHECK (kind IN ('task','next','reserve','hold','unhold','steer','scope','cancel','answer','repair','agents','review','control','task_action','action')),
  payload_json   TEXT NOT NULL,
  ceiling_digest TEXT NOT NULL,
  state          TEXT NOT NULL CHECK (state IN ('drafting','pending','confirming','confirmed','refused','dismissed','expired')),
  created_at     TEXT NOT NULL,
  resolved_at    TEXT,
  resolved_by    TEXT,
  outcome_json   TEXT
);
CREATE TABLE coordinator_proposal (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  cid          TEXT NOT NULL REFERENCES credential(id),
  name         TEXT NOT NULL,
  repo         TEXT NOT NULL,
  kind         TEXT NOT NULL CHECK (kind IN ('next','reserve','hold','unhold','scope','cancel','answer')),
  payload_json TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('pending','confirming','confirmed','refused','dismissed','expired')),
  created_at   TEXT NOT NULL,
  resolved_at  TEXT,
  resolved_by  TEXT,
  outcome_json TEXT
);
CREATE INDEX coordinator_proposal_state ON coordinator_proposal (state, repo);
CREATE TABLE mate_turn (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  approver          TEXT NOT NULL,
  session           INTEGER NOT NULL REFERENCES "lead_session"(id),
  thread            INTEGER NOT NULL REFERENCES "lead_thread"(id),
  credential_key    TEXT NOT NULL,
  state             TEXT NOT NULL CHECK (state IN ('queued','running','answered','failed')),
  generation        INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  deadline_at       TEXT NOT NULL,
  finished_at       TEXT,
  reserved_microusd INTEGER NOT NULL,
  settled_microusd  INTEGER,
  steps             INTEGER NOT NULL DEFAULT 0,
  tokens_in         INTEGER,
  tokens_out        INTEGER,
  failure_reason    TEXT
, route TEXT CHECK (route IS NULL OR route IN ('default','fast','escalated')), failure_detail TEXT CHECK (failure_detail IS NULL OR failure_detail IN ('not-installed','sign-in','refused','lost','timeout-silent','timeout-output')), ${V234_WORK_COLUMN});
CREATE INDEX mate_turn_live ON mate_turn (approver, state);
CREATE TABLE hold (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  owner_kind TEXT NOT NULL CHECK (owner_kind IN ('operator','decision','incident','backoff','contest','revision','stop')),
  owner_id   TEXT NOT NULL,
  reason     TEXT NOT NULL,
  until      TEXT,
  held_at    TEXT NOT NULL,
  UNIQUE (owner_kind, owner_id)
);
CREATE TABLE claim (
  lease_id         TEXT PRIMARY KEY,
  task_ref         INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  lease_generation INTEGER NOT NULL,
  runner           TEXT NOT NULL,
  acquired_at      TEXT NOT NULL,
  expires_at       TEXT NOT NULL,
  heartbeat_at     TEXT NOT NULL,
  released_at      TEXT,
  -- Who let go, because "released" alone conflates four different events:
  -- the runner handing it back ('released'), a completion being accepted
  -- ('completed'), expiry reap ('reaped'), and dead-runner recovery
  -- ('recovered'). A retry that finds its lease released must know which:
  -- answering "duplicate" to a runner whose lease was in fact reclaimed
  -- would accept work the reclaim already disowned.
  released_by      TEXT, incarnation TEXT,
  UNIQUE (task_ref, lease_generation)
);
CREATE TABLE capability (
  repo             TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('env','cli','mcp','ci','other')),
  name             TEXT NOT NULL,
  probe            TEXT,
  status           TEXT NOT NULL DEFAULT 'unprobed' CHECK (status IN ('unprobed','verified','failed')),
  added_by         TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  last_verified_at TEXT,
  -- Who ran the probe that produced this status. Verification is a claim
  -- about one environment: the machine whose shell answered. Another runner
  -- trusts it only by re-proving it where it stands, which is what tick does.
  verified_by      TEXT,
  -- The probe's own words when it said no — "exit 1", "timed out", "sh not
  -- found". Collapsing those into one bit would discard exactly the detail
  -- that tells an operator whether to paste a key or fix a PATH.
  last_result      TEXT,
  expires_at       TEXT,
  PRIMARY KEY (repo, kind, name)
);`,
`CREATE TABLE run (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref      INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  lease_id      TEXT NOT NULL,
  runner        TEXT NOT NULL,
  -- v24 dispatch stamps: the digests this invocation was PROVED against
  -- (warm resume matches on both), and the provider CLI version as
  -- provenance — never authority.
  scope_digest     TEXT,
  profile_digest   TEXT,
  provider_version TEXT,
  -- 'repair' is a resumed session mending its own malformed park payload.
  -- Deliberately NOT 'driver': the design's driver is the event-woken gate
  -- role that first exists at M4, and recording repair under that name now
  -- would make the two indistinguishable in every cost report afterwards.
  -- 'scout' (v34) reads a repository and delivers a report — its own word
  -- so scouting spend never hides under planning or building.
  role          TEXT NOT NULL DEFAULT 'builder' CHECK (role IN ('builder','repair','planner','reviewer','scout')),
  -- Which provider harness this attempt ran on (v9). The default is a
  -- truthful backfill for history: every run before v9 passed through the
  -- fixed claude gateway. New dispatches always supply it explicitly.
  provider      TEXT NOT NULL DEFAULT 'claude',
  parent_run    INTEGER REFERENCES run(id),
  -- The agent session, kept so a malformed park can be repaired by resuming
  -- the conversation that produced it instead of paying for a fresh one.
  session_id    TEXT,
  -- HEAD before the agent spent anything. Evidence is a diff against this,
  -- not against whatever the index looked like when the agent stopped: an
  -- agent that staged or committed before parking would otherwise show a
  -- clean diff over material changes.
  base_revision TEXT,
  branch        TEXT,
  worktree      TEXT,
  model         TEXT,
  phase         TEXT,
  contestant    INTEGER,
  -- 'interrupted' (v25) is a held attended session cut down mid-flight —
  -- fence, expiry, crash custody, or shutdown. A real word, never a
  -- synthesized park; the one-shot road keeps writing failed/interrupted
  -- as outcome+reason exactly as before.
  outcome       TEXT CHECK (outcome IN ('built','failed','refused','parked','no-change','interrupted')),
  reason        TEXT,
  committed     INTEGER,
  -- The attended authorization this run consumed (v25) — the ruling-12
  -- attempt identity, stamped in the same transaction that consumes the
  -- one attempt. NULL = ordinary approved/tournament dispatch.
  attended_authorization TEXT,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  -- Stamped by the invocation gateway the instant before the provider
  -- process spawns. A run without it never paid anything; the zero-token
  -- invariant is "provider spawns == runs carrying this stamp".
  provider_started_at TEXT,
  tokens_in     INTEGER,
  tokens_out    INTEGER,
  cost_usd      REAL,
  -- The provider's own usage object, bounded, for when the parsed columns
  -- above turn out to have missed something. NULL = unmeasured, and the
  -- brief says so rather than summing a lie.
  usage_json    TEXT,
  -- HEAD after the agent, as accepted. The builder owns commits; an agent
  -- that moved HEAD itself is refused, so this names the exact commit any
  -- publication may push.
  head_revision TEXT,
  -- The validated terminal handoff's conclusion — bounded, typed at
  -- ingestion, and the only agent prose a PR body may quote.
  handoff       TEXT,
  -- The fallback-chain and credential stamps (v30), inline since v34 —
  -- the same columns ALTER appended on older files; the v34 rebuild
  -- recognizes both placements as one shape.
  chain_cycle INTEGER, chain_index INTEGER, entry_digest TEXT, auth_mode TEXT, terminal_class TEXT, quality_mode TEXT NOT NULL DEFAULT 'default' CHECK (quality_mode IN ('default','strict')), plan_revision INTEGER REFERENCES plan_revision(id), authority_digest TEXT, watch_incarnation TEXT, review_attempt INTEGER, agent_reported_usage_json TEXT, acp_billing_json TEXT, agent_turns INTEGER CHECK (agent_turns IS NULL OR agent_turns >= 0), sandbox_access TEXT, sandbox_network TEXT, planning_generation INTEGER NOT NULL DEFAULT 0, steer_opened_at TEXT, steer_closed_at TEXT, live_input_opened_at TEXT, live_input_closed_at TEXT, live_pause_limit_ms INTEGER, attempt_key TEXT, model_reported TEXT, billing_basis TEXT CHECK (billing_basis IS NULL OR billing_basis IN ('evidence','default')), cost_unknown INTEGER NOT NULL DEFAULT 0 CHECK (cost_unknown IN (0, 1)), exec_class TEXT CHECK (exec_class IS NULL OR exec_class IN ('model','infrastructure')), agent_said_json TEXT CHECK (agent_said_json IS NULL OR length(agent_said_json) BETWEEN 2 AND 4096), plan_problems_json TEXT CHECK (plan_problems_json IS NULL OR length(plan_problems_json) BETWEEN 2 AND 4096), crash_recoveries INTEGER NOT NULL DEFAULT 0 CHECK (crash_recoveries >= 0), ${V212_PASS_KIND_COLUMN},
  -- v29 (the reviewer role): artifact-only runs carry NO workspace,
  -- honestly — every other role requires both (exclusive, no sentinels).
  CHECK ((role = 'reviewer' AND branch IS NULL AND worktree IS NULL)
      OR (role <> 'reviewer' AND branch IS NOT NULL AND worktree IS NOT NULL))
);
CREATE TABLE artifact (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  run            INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('diff','status','park-payload','plan','terminal-diff','diff-stat','handoff','revision-brief','base-tree','report','proof','check-log','screenshot','structured-output','plan-contract','review-context')),
  key            TEXT NOT NULL,
  bytes_original INTEGER NOT NULL,
  bytes_stored   INTEGER NOT NULL,
  truncated      INTEGER NOT NULL DEFAULT 0,
  sha256         TEXT NOT NULL,
  capture        TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  redacted       INTEGER NOT NULL DEFAULT 0,
  -- Typed capture verdict (v14, finding 20): authority never parses the
  -- prose capture description again. NULL = recorded before v14.
  capture_status TEXT CHECK (capture_status IN ('ok','failed'))
);
CREATE TABLE decision_artifact (
  decision INTEGER NOT NULL REFERENCES decision(id) ON DELETE CASCADE,
  artifact INTEGER NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  PRIMARY KEY (decision, artifact)
);
CREATE TABLE run_decision (
  run      INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  decision INTEGER NOT NULL REFERENCES decision(id) ON DELETE CASCADE,
  choice   TEXT NOT NULL,
  note     TEXT,
  PRIMARY KEY (run, decision)
);
CREATE TABLE incident (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run         INTEGER NOT NULL UNIQUE REFERENCES run(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('malformed-decision','attempts-exhausted','commit-failure','malformed-plan','plan-attempts-exhausted','malformed-report','malformed-proof')),
  created_at  TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by TEXT
);
CREATE TABLE backend_grant (
  repo             TEXT NOT NULL,
  backend          TEXT NOT NULL,
  paths            TEXT NOT NULL DEFAULT '[]',
  mutations        TEXT NOT NULL DEFAULT '[]',
  selector         TEXT NOT NULL,
  credential_scope TEXT,
  observed_by_git  INTEGER NOT NULL,
  granted_at       TEXT NOT NULL,
  granted_by       TEXT NOT NULL,
  -- External dispatch (v20): a SEPARATE authority from tracker writes —
  -- "this plane will BUILD what this tracker nominates". Never granted
  -- by default; dispatch=1 requires remote_repo and plane_id (enforced
  -- in saveGrant — ALTER ADD COLUMN cannot carry cross-column CHECKs).
  dispatch                INTEGER NOT NULL DEFAULT 0 CHECK (dispatch IN (0, 1)),
  remote_repo             TEXT,
  plane_id                TEXT,
  dispatch_blocked        TEXT CHECK (dispatch_blocked IN ('pending-marker','unreachable','foreign','missing','multiple-or-malformed')),
  dispatch_blocked_at     TEXT,
  dispatch_blocked_detail TEXT,
  PRIMARY KEY (repo, backend)
);
CREATE TABLE external_mirror (
  local_task_id   TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  backend         TEXT NOT NULL,
  remote_repo     TEXT NOT NULL,
  remote_id       TEXT NOT NULL,
  provenance      TEXT NOT NULL CHECK (provenance IN ('local-create','intake','granted-all')),
  intake_grant    INTEGER,
  established_by  TEXT NOT NULL,
  established_at  TEXT NOT NULL,
  remote_state    TEXT NOT NULL CHECK (remote_state IN ('open','closed','missing')),
  close_generation INTEGER,
  sync_generation INTEGER NOT NULL DEFAULT 0,
  dispatch_ok     INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_ok IN (0, 1)),
  reopened_by     TEXT,
  reopened_at     TEXT,
  CHECK ((provenance = 'intake') = (intake_grant IS NOT NULL)),
  UNIQUE (backend, remote_repo, remote_id)
);`,
`CREATE TRIGGER external_mirror_immutable
BEFORE UPDATE ON external_mirror
WHEN OLD.backend IS NOT NEW.backend OR OLD.remote_repo IS NOT NEW.remote_repo
  OR OLD.remote_id IS NOT NEW.remote_id OR OLD.provenance IS NOT NEW.provenance
  OR OLD.intake_grant IS NOT NEW.intake_grant
  OR OLD.established_by IS NOT NEW.established_by OR OLD.established_at IS NOT NEW.established_at
BEGIN
  SELECT RAISE(ABORT, 'external mirror identity is immutable');
END;
CREATE TABLE sync_ledger (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  backend     TEXT NOT NULL,
  remote_repo TEXT NOT NULL,
  generation  INTEGER NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  outcome     TEXT CHECK (outcome IN ('complete','capped','failed')),
  candidates  INTEGER NOT NULL DEFAULT 0,
  mirrored    INTEGER NOT NULL DEFAULT 0,
  detail      TEXT,
  UNIQUE (backend, remote_repo, generation)
);
CREATE TABLE external_intent (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  mirror       TEXT NOT NULL REFERENCES external_mirror(local_task_id),
  kind         TEXT NOT NULL CHECK (kind IN ('comment','transition','close')),
  body         TEXT,
  state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','refused')),
  attempts     INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TEXT NOT NULL,
  delivered_at TEXT
);
CREATE TABLE ci_observation (
  github_repo TEXT NOT NULL,
  pr_number   INTEGER NOT NULL,
  head_sha    TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('passing','failing','running','none')),
  generation  INTEGER NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (github_repo, pr_number)
);
CREATE TABLE merge_intent (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  publication   INTEGER NOT NULL UNIQUE REFERENCES publication(id),
  grant_terms_hash TEXT NOT NULL,
  head_sha      TEXT NOT NULL,
  method        TEXT NOT NULL CHECK (method IN ('squash','merge','rebase')),
  delete_branch INTEGER NOT NULL DEFAULT 0 CHECK (delete_branch IN (0, 1)),
  state         TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','claimed','waiting-human','firing','merged','refused','superseded')),
  claimed_by    TEXT,
  claimed_until TEXT,
  -- v29 (modes): WHOSE signature this intent fires under, bound at
  -- creation and re-proved in the firing CAS — 'grant' = the grant
  -- ceremony's own unattended-merge signature; 'mode' = a live automerge
  -- mode; 'human' = the per-merge password ceremony.
  authority_basis TEXT NOT NULL DEFAULT 'grant' CHECK (authority_basis IN ('grant','mode','human')),
  mode_digest   TEXT,
  -- v29: the durable one-winner linearization point — the CAS into
  -- 'firing' stamps both; staleness is firing_deadline passing, never a
  -- guess.
  firing_at     TEXT,
  firing_deadline TEXT,
  generation    INTEGER NOT NULL DEFAULT 0,
  attempts      INTEGER NOT NULL DEFAULT 0,
  last_error    TEXT,
  receipt       TEXT,
  created_at    TEXT NOT NULL,
  settled_at    TEXT,
  CHECK (state <> 'claimed' OR (claimed_by IS NOT NULL AND claimed_until IS NOT NULL)),
  CHECK (state <> 'firing' OR (firing_at IS NOT NULL AND firing_deadline IS NOT NULL))
);
CREATE TABLE merge_blocker (
  publication INTEGER NOT NULL REFERENCES publication(id),
  reason      TEXT NOT NULL CHECK (reason IN ('repair-open')),
  task_id     TEXT,
  created_at  TEXT NOT NULL,
  -- v29: lifting is a stamp, not a DELETE — who unblocked, and when, is
  -- an audit answer the People screen promises. One LIVE blocker per
  -- publication (partial unique in the post-migration block); lifted
  -- rows are history and never block a new block.
  lifted_at   TEXT,
  lifted_by   TEXT
);
CREATE TABLE operating_mode (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  name            TEXT NOT NULL CHECK (name IN ('standard','hands-off')),
  terms_json      TEXT NOT NULL,
  digest          TEXT NOT NULL,
  signed_by       TEXT NOT NULL REFERENCES approver(name) ON DELETE RESTRICT,
  signed_at       TEXT NOT NULL,
  absolute_expiry TEXT NOT NULL,
  revoked_at      TEXT,
  revoked_by      TEXT,
  revoke_reason   TEXT
);
CREATE UNIQUE INDEX one_live_mode_per_repo
  ON operating_mode (repo) WHERE revoked_at IS NULL;
CREATE TABLE operating_mode_event (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  mode     INTEGER NOT NULL REFERENCES operating_mode(id),
  kind     TEXT NOT NULL CHECK (kind IN ('signed','renewed','revoked','expired-closed','signer-revoked')),
  actor    TEXT NOT NULL,
  at       TEXT NOT NULL
);
CREATE TABLE invite (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  token_hash  TEXT NOT NULL UNIQUE,
  role        TEXT NOT NULL CHECK (role IN ('approver','viewer')),
  minted_by   TEXT NOT NULL REFERENCES approver(name) ON DELETE RESTRICT,
  minted_at   TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  consumed_by TEXT,
  consumed_at TEXT,
  revoked_at  TEXT
, projects_json TEXT);
CREATE TABLE mode_rail (
  repo            TEXT NOT NULL,
  utc_day         TEXT NOT NULL,
  reserved_starts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (repo, utc_day)
);
CREATE TABLE task_scope (
  task_id         TEXT PRIMARY KEY REFERENCES task(id) ON DELETE CASCADE,
  goal            TEXT NOT NULL,
  out_of_scope    TEXT,
  touches         TEXT NOT NULL DEFAULT '[]',
  proposed_at     TEXT NOT NULL,
  digest          TEXT NOT NULL,
  -- The dollar cap per build attempt, integer micro-dollars (v15):
  -- approved spend, digest-bound, enforced by the provider's own stop.
  budget_microusd INTEGER,
  approved_at     TEXT,
  approved_by     TEXT,
  approved_digest TEXT,
  -- The execution profile (v24, Parity II foundations): WHAT RUNS, bound
  -- into what the operator signs. profile_json = the working profile;
  -- approved_profile_json = the immutable snapshot the approval act took;
  -- digest_version 1 = legacy fields-only digest (grandfathered), 2 =
  -- profile-bearing. profile_state 'unresolved' blocks dispatch AND
  -- approval, with its reason in words. Provenance (resolvedFrom,
  -- grandfathered, provider version) lives in profile_provenance and
  -- NEVER enters a digest.
  profile_json          TEXT,
  profile_state         TEXT NOT NULL DEFAULT 'resolved' CHECK (profile_state IN ('resolved','unresolved')),
  unresolved_reason     TEXT,
  approved_profile_json TEXT,
  digest_version        INTEGER NOT NULL DEFAULT 1,
  profile_provenance    TEXT,
  -- The EXPLICIT fallback chain (v30, fallback chains). proposed_chain_json
  -- is the WORKING snapshot saveScope binds the digest to when the repo has
  -- configured fallbacks (mirrors profile_json); approved_chain_json is the
  -- immutable snapshot the approval COPIED from it (mirrors
  -- approved_profile_json = profile_json), so what is sealed is exactly what
  -- the signed digest bound — never re-resolved. Both NULL = a legacy
  -- single-profile (or no-profile) scope, untouched. approval_kind names
  -- which the approval sealed: 'profile' (legacy) or 'chain'.
  proposed_chain_json   TEXT,
  approved_chain_json   TEXT,
  -- The signed acceptance rubric (v39, Acceptance Contract v2): the SAME
  -- additive shape as every digest-bound field before it. NULL/absent
  -- reads back as [] and digests exactly as a rubric-less scope always
  -- has -- grandfathering is this column simply not existing on a row
  -- nobody has rewritten since. What makes a rubric MANDATORY going
  -- forward is enforced by the authoring roads (proposeGuarded,
  -- createConsoleTask, routine firing, the planner), never by this
  -- schema or by saveScope itself.
  acceptance_json       TEXT,
  -- The concrete quality policy (v41), folded into digest only when strict
  -- so every historical/default approval remains byte-identical.
  quality_mode          TEXT NOT NULL DEFAULT 'default' CHECK (quality_mode IN ('default','strict')),
  approval_kind         TEXT NOT NULL DEFAULT 'profile' CHECK (approval_kind IN ('profile','chain')),
  -- The phase route (v47, explainable risk-aware routing). risk_level is
  -- the signed risk; proposed_route_json is the WORKING canonical route
  -- saveScope computed from risk, quality, evidence, publication, the
  -- configured candidate tiers, and the task's overrides; EVERY route
  -- filed since v47 folds its digest into the scope digest, routine-shaped
  -- ones included. approved_route_json is the immutable snapshot the seal
  -- COPIED, exactly as approved_profile_json mirrors profile_json —
  -- dispatch re-proves against it and mutable configuration can never
  -- rewrite it. route_era is the DURABLE marker: NULL only on a row proven
  -- to predate v47 (legacy — its sealed profile alone governs the build);
  -- the route version on every row saveScope has written since. A row with
  -- an era and a missing or unreadable route is corrupt and FAILS CLOSED
  -- at approval, dispatch, review, and repair alike.
  risk_level            TEXT NOT NULL DEFAULT 'routine' CHECK (risk_level IN ('routine','elevated','high')),
  proposed_route_json   TEXT,
  approved_route_json   TEXT,
  route_era             INTEGER
, proposed_via TEXT, approval_basis TEXT, mode_digest TEXT, candidate TEXT, release_terms_json TEXT, release_check_json TEXT, computer_use_json TEXT);
CREATE TABLE approver (
  name            TEXT PRIMARY KEY,
  credential_hash TEXT NOT NULL,
  added_at        TEXT NOT NULL,
  -- v29 (multi-user): 'viewer' authenticates and reads; every
  -- consequential act requires ACTIVE role 'approver'. Revocation is a
  -- stamp — history stays attributable forever.
  role            TEXT NOT NULL DEFAULT 'approver' CHECK (role IN ('approver','viewer')),
  revoked_at      TEXT,
  revoked_by      TEXT,
  -- Bumped whenever the credential is replaced. Anything that derives
  -- authority from an approver — a paired Telegram chat, an outstanding
  -- pairing code — records the generation it was granted under, and a
  -- rotation strands every grant from the old one.
  generation      INTEGER NOT NULL DEFAULT 1
, projects_json TEXT, password_set INTEGER NOT NULL DEFAULT 1 CHECK (password_set IN (0,1)));
CREATE TABLE notification_delivery (
  notification INTEGER NOT NULL REFERENCES notification(id) ON DELETE RESTRICT,
  destination TEXT NOT NULL,
  claim_owner TEXT,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  claim_expires_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_attempt_at TEXT,
  last_error TEXT,
  delivered_at TEXT,
  receipt TEXT,
  PRIMARY KEY (notification, destination)
);
CREATE TABLE "lead_turn_evidence" (
  turn       INTEGER NOT NULL REFERENCES mate_turn(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,
  task_id    TEXT NOT NULL,
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  run        INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  artifact   INTEGER NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  sha256     TEXT NOT NULL,
  format     TEXT NOT NULL CHECK (format IN ('png','jpeg')),
  bytes      INTEGER NOT NULL,
  caption    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (turn, ordinal),
  UNIQUE (turn, artifact)
);
CREATE TABLE wake (
  id  INTEGER PRIMARY KEY CHECK (id = 1),
  seq INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE watch_lease (
  runner       TEXT NOT NULL,
  repo         TEXT NOT NULL,
  owner        TEXT NOT NULL,
  generation   INTEGER NOT NULL,
  started_at   TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  PRIMARY KEY (runner, repo)
);
CREATE TABLE watch_episode (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo        TEXT NOT NULL,
  runner      TEXT NOT NULL,
  incarnation TEXT NOT NULL UNIQUE,
  started_at  TEXT NOT NULL,
  ended_at    TEXT,
  ticks       INTEGER NOT NULL DEFAULT 0,
  built       INTEGER NOT NULL DEFAULT 0,
  broke       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE project (
  path           TEXT PRIMARY KEY,
  name           TEXT NOT NULL,
  added_at       TEXT NOT NULL,
  last_opened_at TEXT NOT NULL
, remote_url TEXT, suggest_models INTEGER NOT NULL DEFAULT 1 CHECK (suggest_models IN (0,1)), code_map INTEGER NOT NULL DEFAULT 1 CHECK (code_map IN (0,1)), code_map_enroll_until TEXT, fast_start INTEGER CHECK (fast_start IS NULL OR fast_start IN (0, 1)));
CREATE INDEX project_recent ON project (last_opened_at);
CREATE TABLE publication_grant (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  repo         TEXT NOT NULL,
  github_repo  TEXT NOT NULL,
  remote       TEXT NOT NULL,
  head_prefix  TEXT NOT NULL,
  base         TEXT NOT NULL,
  capabilities TEXT NOT NULL,
  selector     TEXT NOT NULL CHECK (selector IN ('ours','all')),
  draft        INTEGER NOT NULL DEFAULT 1,
  granted_by   TEXT NOT NULL,
  granted_at   TEXT NOT NULL,
  revoked_by   TEXT,
  revoked_at   TEXT
, merge INTEGER NOT NULL DEFAULT 0 CHECK (merge IN (0, 1)), merge_method TEXT CHECK (merge_method IN ('squash','merge','rebase')), merge_delete_branch INTEGER NOT NULL DEFAULT 0 CHECK (merge_delete_branch IN (0, 1)), publish_on TEXT NOT NULL DEFAULT 'build' CHECK (publish_on IN ('build', 'complete')), merge_when_green INTEGER NOT NULL DEFAULT 0 CHECK (merge_when_green IN (0, 1)));
CREATE UNIQUE INDEX publication_grant_live
  ON publication_grant (repo) WHERE revoked_at IS NULL;
CREATE TABLE publication (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run         INTEGER NOT NULL UNIQUE REFERENCES run(id) ON DELETE CASCADE,
  task_ref    INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  github_repo TEXT NOT NULL,
  remote      TEXT NOT NULL,
  base        TEXT NOT NULL,
  head        TEXT NOT NULL,
  head_sha    TEXT NOT NULL,
  body_hash   TEXT NOT NULL,
  draft       INTEGER NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('intended','pushed','opened','failed')),
  pr_number   INTEGER,
  pr_url      TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  last_error  TEXT,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  -- The remote's own verdict, observed (M8 audit C-6): MERGED/CLOSED ends
  -- the watch without widening the local state CHECK.
  remote_state TEXT,
  -- What CI was last SEEN doing, and when (audit SD-4): the review queue
  -- ranks observed-passing first and never upgrades silence to green.
  last_check_state TEXT,
  last_check_at    TEXT
);
CREATE TABLE runner (
  name            TEXT PRIMARY KEY,
  host            TEXT NOT NULL,
  credential_hash TEXT NOT NULL,
  capacity        INTEGER NOT NULL,
  -- What capacity bounds (v14, finding 26): 'tasks' is the original
  -- contract (live claims) and stays the default; 'processes' counts
  -- worker processes via execution_slot and is an explicit opt-in —
  -- an upgrade never silently changes what an operator's number means.
  capacity_mode   TEXT NOT NULL DEFAULT 'tasks' CHECK (capacity_mode IN ('tasks','processes')),
  repos           TEXT NOT NULL DEFAULT '[]',
  agents          TEXT NOT NULL DEFAULT '[]',
  registered_at   TEXT NOT NULL,
  heartbeat_at    TEXT NOT NULL,
  retired_at      TEXT,
  -- The queue column's theme note (v19) — operator prose, display only.
  queue_note      TEXT
);
CREATE TABLE worktree (
  path          TEXT PRIMARY KEY,
  repo          TEXT NOT NULL,
  branch        TEXT NOT NULL,
  runner        TEXT REFERENCES runner(name) ON DELETE SET NULL,
  task_ref      INTEGER REFERENCES task_ref(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL,
  leased_at     TEXT,
  released_at   TEXT,
  -- Reconstructed state is trusted only after it has been checked; see
  -- treehouse's rule about state you did not watch being created.
  verified      INTEGER NOT NULL DEFAULT 0,
  -- Per-occupancy epoch (live-peek findings 16/28): a fresh random value
  -- written ATOMICALLY with every lease and rotated on release, so it can
  -- never repeat across release/forget/adopt/recreation. An observation
  -- proved against one epoch is DISCARDED if the epoch moved before it
  -- rendered — the fence that keeps a successor occupant's files out of a
  -- predecessor's page.
  lease_epoch   TEXT,
  -- The approved setup this checkout last ran to completion (M5.7):
  -- matching the live setup's digest is the cache hit; anything else runs
  -- it again before an agent may spawn here.
  setup_digest  TEXT
);
CREATE TABLE worktree_setup (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo        TEXT NOT NULL,
  command     TEXT NOT NULL,
  timeout_ms  INTEGER NOT NULL,
  digest      TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  revoked_at  TEXT,
  revoked_by  TEXT
);
CREATE UNIQUE INDEX worktree_setup_live
  ON worktree_setup (repo) WHERE revoked_at IS NULL;
CREATE TABLE verify_command (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo        TEXT NOT NULL,
  command     TEXT NOT NULL,
  timeout_ms  INTEGER NOT NULL,
  digest      TEXT NOT NULL,
  -- v45: opt-in authority for exactly one post-commit replay of this
  -- setup digest when the verification command cannot start because a
  -- required project executable is unavailable. NULL preserves every older grant.
  recovery_setup_digest TEXT,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  revoked_at  TEXT,
  revoked_by  TEXT
);
CREATE UNIQUE INDEX verify_command_live
  ON verify_command (repo) WHERE revoked_at IS NULL;
CREATE TABLE proof_verdict (
  run         INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  verdict     TEXT NOT NULL CHECK (verdict IN ('verified','attested','short','refuted')),
  reasons_json TEXT NOT NULL,
  decided_at  TEXT NOT NULL,
  -- v39: the criterion-to-evidence matrix adjudicate() computed alongside
  -- the verdict -- one shared render, never re-derived. NULL for every
  -- verdict decided before this migration, and for any run whose scope
  -- signed no rubric (adjudicate returns [] and this column stores NULL,
  -- not "[]", so a surface can tell "no matrix" from "an empty one" --
  -- not that the two currently read any differently).
  matrix_json TEXT,
  -- v40 (evidence-review-v1): the verdict adjudicate() computed, BEFORE an
  -- independent reviewer's judgements were folded in — NULL means "no
  -- review folded", reading back exactly as today. Never overwritten once
  -- set: one SUCCESSFUL review per source run, ever (v50's
  -- one_successful_root_review_per_source), so this is written at most
  -- once, by the same transaction that folds it.
  machine_verdict TEXT CHECK (machine_verdict IS NULL OR machine_verdict IN ('verified','attested','short','refuted'))
);
CREATE TABLE criterion_review (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  reviewer_run  INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  source_run    INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  criterion_id  TEXT NOT NULL,
  judgement     TEXT NOT NULL CHECK (judgement IN ('upholds','contradicts','cannot-tell')),
  note          TEXT NOT NULL,
  artifact      INTEGER NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  artifact_sha  TEXT NOT NULL,
  author        TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  -- Audit hardening (still evidence-review-v1, unreleased): every input the
  -- reviewer was actually shown, hash-bound and RE-VALIDATED against the
  -- live store at ingest time by ingestReview() -- never trusted from the
  -- caller's say-so. NULL exactly when that input never existed for this
  -- run (no verify command configured, no screenshots claimed): an
  -- omission, recorded as one, never confused with a mismatch.
  scope_digest       TEXT,
  head_sha           TEXT,
  proof_artifact     INTEGER,
  proof_sha          TEXT,
  check_log_artifact INTEGER,
  check_log_sha      TEXT,
  screenshots_json   TEXT NOT NULL DEFAULT '[]',
  -- v51 (inherited review context): the sealed context inventory the
  -- reviewer was shown, hash-bound and re-validated at ingest exactly like
  -- the proof. NULL exactly when the run captured no inventory (every run
  -- that is not a revision, and every run before v51).
  context_artifact   INTEGER,
  context_sha        TEXT
);
CREATE TABLE repair_chain (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  root_task       TEXT NOT NULL,
  source_run      INTEGER NOT NULL UNIQUE REFERENCES run(id) ON DELETE CASCADE,
  attempt         INTEGER NOT NULL,
  draft_task      TEXT,
  basis           TEXT NOT NULL CHECK (basis IN ('human','mode')),
  mode_digest     TEXT,
  unresolved_json TEXT NOT NULL,
  outcome         TEXT NOT NULL DEFAULT 'drafted'
                    CHECK (outcome IN ('drafted','attempts-spent','no-progress','integrity-refused','resolved')),
  created_at      TEXT NOT NULL,
  settled_at      TEXT
);
CREATE INDEX repair_chain_root ON repair_chain (root_task, attempt);
CREATE TABLE proof_acceptance (
  run         INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  approver    TEXT NOT NULL,
  note        TEXT,
  accepted_at TEXT NOT NULL
);
CREATE TABLE run_note (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run        INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  author     TEXT NOT NULL,
  note       TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE intake_grant (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  repo        TEXT NOT NULL,
  github      TEXT NOT NULL,
  label       TEXT NOT NULL,
  reviewers   TEXT,
  approved_by TEXT NOT NULL,
  approved_at TEXT NOT NULL,
  revoked_at  TEXT,
  revoked_by  TEXT
);
CREATE UNIQUE INDEX intake_grant_live
  ON intake_grant (repo) WHERE revoked_at IS NULL;
CREATE TABLE diff_comment (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  artifact      INTEGER NOT NULL REFERENCES artifact(id) ON DELETE CASCADE,
  artifact_sha  TEXT NOT NULL,
  run           INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  path          TEXT,
  line          INTEGER,
  note          TEXT NOT NULL,
  author        TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  superseded_by INTEGER REFERENCES diff_comment(id),
  consumed_by   TEXT,
  -- Where an ingested comment came from (M8.17): gh:<owner/name>:<id>.
  -- The GitHub comment id is the idempotency key — one ingest, ever.
  -- Its unique index is created AFTER migration (see openStore): a
  -- database whose diff_comment predates the column would die on an
  -- index statement inside this schema block before addColumn could run.
  source_key    TEXT
, reviewer_run INTEGER REFERENCES run(id), severity TEXT CHECK (severity IN ('note','question','problem')), image_json TEXT);
CREATE TABLE review_request (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run             INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  -- Who asked, as words for the page. AUTHORITY lives in basis/mode_digest
  -- below, never in this string (Codex reviewer round 1, finding 4: an
  -- operator who NAMES themselves 'mode:…' must not be misclassified).
  requested_by    TEXT NOT NULL,
  -- 'human' = an operator's credentialed ask, always dispatchable.
  -- 'mode' = a reviewAuto mode queued it; dispatch re-proves the EXACT
  -- digest below is still the active mode — a renewal is a new signature
  -- and does not inherit its predecessor's queued asks.
  basis           TEXT NOT NULL DEFAULT 'human' CHECK (basis IN ('human','mode')),
  mode_digest     TEXT,
  -- v47: the approved route digest the request was queued under. Admission
  -- re-proves the task's sealed route still carries it — a re-approved
  -- task with a different route spends the request unrun, in words.
  route_digest    TEXT,
  requested_at    TEXT NOT NULL,
  consumed_at     TEXT,
  consumed_reason TEXT,
  -- v50: the ROOT reviewer run this request was spent on — written by the
  -- very admission that consumed it, so a request and its attempt are one
  -- durable fact. NULL on a request spent without a run (route-changed,
  -- mode-ended, already-reviewed, …) and on any v49 row the migration
  -- could not bind to exactly one root.
  reviewer_run    INTEGER REFERENCES run(id),
  -- v50 (explicit-only retries): how the ask was PRODUCED, apart from
  -- whose authority it carries. 'operator' = a fresh credentialed act
  -- (task review, the Retry review button). 'automatic' = a build
  -- disposition's producer (a reviewAuto mode, a Strict / release scope)
  -- — one-shot per source run: it queues the first attempt only, and a
  -- replayed disposition (crash recovery, a re-dispose) can neither queue
  -- nor admit a retry. Request and admission both refuse on it BEFORE
  -- any rail or run exists; a mode-basis row is automatic whatever this
  -- column says.
  origin          TEXT NOT NULL DEFAULT 'operator' CHECK (origin IN ('operator','automatic'))
, ${V212_PASS_KIND_COLUMN});
CREATE TABLE task_steer (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref      INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  author        TEXT NOT NULL,
  note          TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  attached_run  INTEGER REFERENCES run(id),
  attached_at   TEXT,
  delivered_at  TEXT,
  superseded_at TEXT,
  -- v24 (ruling 11): authorship is a VERIFIED principal or it is history.
  -- The default is the legacy label so any road that forgets to say
  -- otherwise fails closed into "unverified".
  authorship_state  TEXT NOT NULL DEFAULT 'unverified-legacy' CHECK (authorship_state IN ('verified','unverified-legacy')),
  superseded_reason TEXT, mailed_run INTEGER REFERENCES run(id), mailed_at TEXT, acked_at TEXT, live_uuid TEXT, live_sends INTEGER NOT NULL DEFAULT 0, live_sent_at TEXT, live_missed_at TEXT,
  CHECK ((attached_run IS NULL) = (attached_at IS NULL)),
  CHECK (delivered_at IS NULL OR attached_run IS NOT NULL)
);
CREATE TABLE plan_revision (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref         INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  revision         INTEGER NOT NULL,
  artifact         INTEGER NOT NULL REFERENCES artifact(id),
  parent_hash      TEXT,
  reason           TEXT NOT NULL,
  evidence_link    TEXT,
  author           TEXT NOT NULL,
  origin_run       INTEGER REFERENCES run(id),
  kind             TEXT NOT NULL CHECK (kind IN ('initial', 'operator-edit', 'builder-proposal')),
  authority_kind   TEXT NOT NULL CHECK (authority_kind IN ('plan-only', 'authority-change')),
  authority_digest TEXT NOT NULL,
  changed_fields   TEXT,
  status           TEXT NOT NULL CHECK (status IN ('applied', 'blocked', 'rejected')),
  created_at       TEXT NOT NULL,
  resolved_at      TEXT,
  resolved_by      TEXT, planning_generation INTEGER NOT NULL DEFAULT 0,
  UNIQUE (task_ref, revision)
);
CREATE TABLE run_checkpoint (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run           INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_ref      INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  plan_revision INTEGER NOT NULL REFERENCES plan_revision(id),
  snapshot_json TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE push_subscription (
  id                        INTEGER PRIMARY KEY AUTOINCREMENT,
  endpoint                  TEXT NOT NULL,
  p256dh                    TEXT NOT NULL,
  auth                      TEXT NOT NULL,
  approver                  TEXT NOT NULL,
  approver_generation       INTEGER NOT NULL,
  ua_words                  TEXT NOT NULL,
  vapid_fingerprint         TEXT NOT NULL,
  starts_after_notification INTEGER NOT NULL,
  created_at                TEXT NOT NULL,
  last_ok_at                TEXT,
  consecutive_failures      INTEGER NOT NULL DEFAULT 0,
  retired_at                TEXT,
  retired_reason            TEXT
);
CREATE UNIQUE INDEX push_subscription_live
  ON push_subscription (endpoint) WHERE retired_at IS NULL;
CREATE TABLE push_delivery (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  notification     INTEGER NOT NULL REFERENCES notification(id) ON DELETE CASCADE,
  subscription     INTEGER NOT NULL REFERENCES push_subscription(id) ON DELETE CASCADE,
  state            TEXT NOT NULL DEFAULT 'pending'
                     CHECK (state IN ('pending','claimed','accepted','rejected','undeliverable','retired')),
  claim_owner      TEXT,
  claim_expires_at TEXT,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  attempts         INTEGER NOT NULL DEFAULT 0,
  next_attempt_at  TEXT,
  last_error       TEXT,
  created_at       TEXT NOT NULL,
  accepted_at      TEXT,
  UNIQUE (notification, subscription),
  CHECK (state <> 'claimed' OR (claim_owner IS NOT NULL AND claim_expires_at IS NOT NULL))
);
CREATE INDEX push_delivery_due
  ON push_delivery (state, next_attempt_at) WHERE state IN ('pending','claimed');
CREATE TABLE mutation (
  idempotency_key TEXT PRIMARY KEY,
  operation       TEXT NOT NULL,
  result          TEXT NOT NULL,
  actor           TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE TABLE run_process (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  pid INTEGER CHECK (pid > 0),
  host TEXT NOT NULL,
  process_group INTEGER NOT NULL CHECK (process_group IN (0,1)),
  observed_at TEXT NOT NULL,
  exited_at TEXT,
  boot_id TEXT,
  containment TEXT,
  container TEXT,
  container_empty_at TEXT,
  container_identity TEXT
, machine_id TEXT CHECK (machine_id IS NULL OR length(machine_id) = 32));
CREATE INDEX run_process_by_run ON run_process(run, exited_at);
CREATE INDEX task_by_state ON task (state);
CREATE INDEX edge_by_blocker ON task_edge (blocker);
CREATE INDEX hold_by_task ON hold (task_ref);
CREATE TABLE learning_capture (
 source INTEGER PRIMARY KEY REFERENCES run(id), reviewer INTEGER NOT NULL REFERENCES run(id),
 repo TEXT NOT NULL, identity TEXT NOT NULL, environment TEXT NOT NULL, payload TEXT NOT NULL, catalog TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE learning_policy (
 repo TEXT PRIMARY KEY, identity TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE project_lesson (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, identity TEXT NOT NULL, source INTEGER NOT NULL REFERENCES run(id),
 reviewer INTEGER NOT NULL REFERENCES run(id), finding TEXT NOT NULL, payload TEXT NOT NULL, sha TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('proposed','adopted','disabled')), version INTEGER NOT NULL DEFAULT 1,
 adopted_by TEXT, UNIQUE(source, finding)
);
CREATE TABLE learning_event (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL,
 action TEXT NOT NULL, before_state TEXT NOT NULL, after_state TEXT NOT NULL, reason TEXT NOT NULL,
 lesson INTEGER REFERENCES project_lesson(id), run INTEGER REFERENCES run(id), evidence TEXT NOT NULL,
 dedupe TEXT UNIQUE
);
CREATE INDEX learning_event_project ON learning_event(repo,id);
CREATE TABLE learning_snapshot (
 run INTEGER PRIMARY KEY REFERENCES run(id), repo TEXT NOT NULL, identity TEXT NOT NULL,
 payload TEXT NOT NULL, sha TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TRIGGER learning_event_no_update BEFORE UPDATE ON learning_event BEGIN SELECT RAISE(ABORT,'learning history is append-only'); END;
CREATE TRIGGER learning_event_no_delete BEFORE DELETE ON learning_event BEGIN SELECT RAISE(ABORT,'learning history is append-only'); END;
CREATE TRIGGER learning_snapshot_no_update BEFORE UPDATE ON learning_snapshot BEGIN SELECT RAISE(ABORT,'learning snapshots are immutable'); END;
CREATE TRIGGER learning_snapshot_no_delete BEFORE DELETE ON learning_snapshot BEGIN SELECT RAISE(ABORT,'learning snapshots are immutable'); END;
CREATE TRIGGER project_lesson_content_immutable BEFORE UPDATE OF repo,identity,source,reviewer,finding,payload,sha ON project_lesson BEGIN SELECT RAISE(ABORT,'learning sources are immutable'); END;
CREATE TRIGGER learning_capture_no_update BEFORE UPDATE ON learning_capture BEGIN SELECT RAISE(ABORT,'learning sources are immutable'); END;
CREATE TRIGGER learning_capture_no_delete BEFORE DELETE ON learning_capture BEGIN SELECT RAISE(ABORT,'learning sources are immutable'); END;
CREATE TABLE project_knowledge (
 repo TEXT PRIMARY KEY, identity TEXT NOT NULL, revision INTEGER NOT NULL, payload TEXT NOT NULL, sha TEXT NOT NULL
);
CREATE TABLE knowledge_change (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, identity TEXT NOT NULL, revision INTEGER NOT NULL,
 actor TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL, sha TEXT NOT NULL,
 UNIQUE(repo,identity,revision)
);
CREATE TABLE knowledge_snapshot (
 run INTEGER PRIMARY KEY REFERENCES run(id), repo TEXT NOT NULL, identity TEXT NOT NULL,
 payload TEXT NOT NULL, sha TEXT NOT NULL
);
CREATE TRIGGER knowledge_change_no_update BEFORE UPDATE ON knowledge_change BEGIN SELECT RAISE(ABORT,'Knowledge history is immutable'); END;
CREATE TRIGGER knowledge_change_no_delete BEFORE DELETE ON knowledge_change BEGIN SELECT RAISE(ABORT,'Knowledge history is immutable'); END;
CREATE TRIGGER knowledge_snapshot_no_update BEFORE UPDATE ON knowledge_snapshot BEGIN SELECT RAISE(ABORT,'Knowledge context is immutable'); END;
CREATE TRIGGER knowledge_snapshot_no_delete BEFORE DELETE ON knowledge_snapshot BEGIN SELECT RAISE(ABORT,'Knowledge context is immutable'); END;
CREATE TABLE project_decision (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, identity TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 claim TEXT NOT NULL, why TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','superseded','retired')),
 supersedes INTEGER REFERENCES project_decision(id),
 decided_by TEXT NOT NULL, decided_at TEXT NOT NULL,
 source_kind TEXT NOT NULL CHECK(source_kind IN ('conversation','task','result','manual','backward-pass')),
 source_ref TEXT, recorded_by TEXT NOT NULL, sha TEXT NOT NULL
);
CREATE INDEX project_decision_repo ON project_decision(repo, status, id);
CREATE TABLE decision_change (
 id INTEGER PRIMARY KEY, decision INTEGER NOT NULL REFERENCES project_decision(id), revision INTEGER NOT NULL,
 actor TEXT NOT NULL, at TEXT NOT NULL, action TEXT NOT NULL, payload TEXT NOT NULL, sha TEXT NOT NULL,
 UNIQUE(decision, revision)
);
CREATE TRIGGER decision_change_no_update BEFORE UPDATE ON decision_change BEGIN SELECT RAISE(ABORT,'Decision history is immutable'); END;
CREATE TRIGGER decision_change_no_delete BEFORE DELETE ON decision_change BEGIN SELECT RAISE(ABORT,'Decision history is immutable'); END;
CREATE TRIGGER project_decision_no_delete BEFORE DELETE ON project_decision BEGIN SELECT RAISE(ABORT,'Decisions are retired, never deleted'); END;
CREATE VIRTUAL TABLE memory_search USING fts5(kind UNINDEXED, ref UNINDEXED, repo UNINDEXED, scope UNINDEXED, title, body, tokenize='unicode61');
CREATE TABLE memory_session (
 id TEXT PRIMARY KEY, repo TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('claude','codex','gemini','lead','crew')),
 source TEXT NOT NULL, seen_at TEXT NOT NULL, surface TEXT NOT NULL, trace_sha TEXT NOT NULL,
 analyzed_at TEXT, verdict TEXT, problem TEXT
);
CREATE INDEX memory_session_repo ON memory_session(repo, seen_at);
CREATE TABLE memory_gap (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, key TEXT NOT NULL, mistake TEXT NOT NULL, proposed TEXT NOT NULL,
 domain TEXT NOT NULL CHECK(domain IN ('project','orchestration')), first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
 retired_at TEXT, retired_reason TEXT, UNIQUE(repo, key)
);
CREATE TABLE memory_sighting (
 gap INTEGER NOT NULL REFERENCES memory_gap(id), session TEXT NOT NULL REFERENCES memory_session(id),
 at TEXT NOT NULL, quote TEXT NOT NULL, PRIMARY KEY(gap, session)
);
CREATE TABLE memory_proposal (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('instruction-add','instruction-remove','decision-add')),
 fingerprint TEXT NOT NULL, title TEXT NOT NULL, rationale TEXT NOT NULL, before_text TEXT, after_text TEXT NOT NULL,
 evidence TEXT NOT NULL, sessions INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','accepted','rejected','stale')),
 created_at TEXT NOT NULL, decided_by TEXT, decided_at TEXT, surface TEXT NOT NULL
);
CREATE INDEX memory_proposal_pending ON memory_proposal(repo, status, fingerprint);
CREATE TABLE memory_rejection (
 repo TEXT NOT NULL, fingerprint TEXT NOT NULL, rejected_at TEXT NOT NULL, rejected_by TEXT NOT NULL, sessions INTEGER NOT NULL, PRIMARY KEY(repo, fingerprint)
);
CREATE TABLE model_seen (
  source        TEXT NOT NULL CHECK (source IN ('claude','codex','gemini','openrouter')),
  id            TEXT NOT NULL,
  name          TEXT NOT NULL,
  input_usd     REAL,
  output_usd    REAL,
  context       INTEGER,
  tools         INTEGER NOT NULL DEFAULT 0,
  released_at   TEXT,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  PRIMARY KEY (source, id)
);
CREATE TABLE runtime_check (
  tool           TEXT PRIMARY KEY CHECK (tool IN ('claude','codex','gemini')),
  installed      TEXT,
  latest         TEXT,
  update_command TEXT,
  problem        TEXT,
  checked_at     TEXT NOT NULL,
  updated_at     TEXT,
  updated_by     TEXT
);
CREATE TABLE model_watch (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  enabled    INTEGER NOT NULL DEFAULT 0,
  checked_at TEXT,
  problem    TEXT,
  changed_by TEXT,
  changed_at TEXT
);
CREATE TABLE skill_package (sha TEXT PRIMARY KEY, payload TEXT NOT NULL);
CREATE TABLE skill_owner (sha TEXT NOT NULL REFERENCES skill_package(sha), actor TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(sha,actor));
CREATE TABLE project_skill_change (repo TEXT NOT NULL, identity TEXT NOT NULL, revision INTEGER NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL, payload TEXT NOT NULL, sha TEXT NOT NULL, PRIMARY KEY(repo,revision));
CREATE TABLE skill_snapshot (run INTEGER PRIMARY KEY REFERENCES run(id), repo TEXT NOT NULL, payload TEXT NOT NULL, sha TEXT NOT NULL);
CREATE TABLE skill_test (task_ref INTEGER PRIMARY KEY REFERENCES task_ref(id), package TEXT NOT NULL REFERENCES skill_package(sha), actor TEXT NOT NULL, request_sha TEXT NOT NULL, sample TEXT NOT NULL, source_run INTEGER REFERENCES run(id), feedback TEXT, identity TEXT NOT NULL);
CREATE TRIGGER skill_package_no_update BEFORE UPDATE ON skill_package BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_package_no_delete BEFORE DELETE ON skill_package BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_owner_no_update BEFORE UPDATE ON skill_owner BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_owner_no_delete BEFORE DELETE ON skill_owner BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER project_skill_change_no_update BEFORE UPDATE ON project_skill_change BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER project_skill_change_no_delete BEFORE DELETE ON project_skill_change BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_snapshot_no_update BEFORE UPDATE ON skill_snapshot BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_snapshot_no_delete BEFORE DELETE ON skill_snapshot BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_test_no_update BEFORE UPDATE ON skill_test BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TRIGGER skill_test_no_delete BEFORE DELETE ON skill_test BEGIN SELECT RAISE(ABORT,'Skill history is immutable'); END;
CREATE TABLE team_lead (
 id TEXT PRIMARY KEY, name TEXT NOT NULL, instructions TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
 status TEXT NOT NULL CHECK(status IN ('active','paused')), created_by TEXT NOT NULL, created_at TEXT NOT NULL
, ${V243_COLUMNS.join(", ")});
CREATE TABLE team_lead_project (
 lead TEXT NOT NULL REFERENCES team_lead(id), project TEXT NOT NULL, PRIMARY KEY(lead,project)
);
CREATE TABLE team_lead_member (
 lead TEXT NOT NULL REFERENCES team_lead(id), account TEXT NOT NULL REFERENCES approver(name),
 role TEXT NOT NULL CHECK(role IN ('viewer','contributor','manager')), active INTEGER NOT NULL DEFAULT 1,
 revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(lead,account)
);
CREATE TABLE team_conversation (
 id TEXT PRIMARY KEY, lead TEXT NOT NULL REFERENCES team_lead(id), title TEXT NOT NULL,
 visibility TEXT NOT NULL CHECK(visibility IN ('private','team')), projects_json TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1, thread INTEGER NOT NULL UNIQUE REFERENCES "lead_thread"(id),
 created_by TEXT NOT NULL REFERENCES approver(name), created_at TEXT NOT NULL, last_claimed_at TEXT
);
CREATE TABLE team_participant (
 conversation TEXT NOT NULL REFERENCES team_conversation(id), account TEXT NOT NULL REFERENCES approver(name),
 role TEXT NOT NULL CHECK(role IN ('viewer','contributor','manager')), active INTEGER NOT NULL DEFAULT 1,
 revision INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(conversation,account)
);
CREATE TABLE team_message (
 message INTEGER PRIMARY KEY REFERENCES "lead_message"(id), conversation TEXT NOT NULL REFERENCES team_conversation(id),
 author TEXT NOT NULL REFERENCES approver(name), author_generation INTEGER NOT NULL, lead_member_revision INTEGER NOT NULL, participant_revision INTEGER NOT NULL, request_id TEXT NOT NULL,
 payload_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','answered','failed','cancelled','uncertain')),
 revision INTEGER NOT NULL DEFAULT 1, generation INTEGER NOT NULL DEFAULT 0, runner TEXT, claimed_at TEXT,
 turn_id INTEGER REFERENCES mate_turn(id), stop_requested INTEGER NOT NULL DEFAULT 0, error TEXT,
 UNIQUE(conversation,author,request_id)
);
CREATE INDEX team_message_queue ON team_message(status,message);
CREATE INDEX team_message_conversation ON team_message(conversation,message);
CREATE UNIQUE INDEX team_message_single_writer ON team_message(conversation) WHERE status='running';
CREATE TABLE team_read (
 conversation TEXT NOT NULL REFERENCES team_conversation(id), account TEXT NOT NULL REFERENCES approver(name),
 message INTEGER NOT NULL, PRIMARY KEY(conversation,account)
);
CREATE TABLE team_follow (
 conversation TEXT NOT NULL REFERENCES team_conversation(id), account TEXT NOT NULL REFERENCES approver(name),
 generation INTEGER NOT NULL, lead_member_revision INTEGER NOT NULL, participant_revision INTEGER NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY(conversation,account)
);
CREATE TABLE team_mate_session (
 session INTEGER PRIMARY KEY REFERENCES "lead_session"(id), thread INTEGER NOT NULL REFERENCES "lead_thread"(id)
);
CREATE INDEX team_mate_session_thread ON team_mate_session(thread,session);
CREATE TABLE team_task_owner (
 task_ref INTEGER PRIMARY KEY REFERENCES task_ref(id), lead TEXT NOT NULL REFERENCES team_lead(id), conversation TEXT REFERENCES team_conversation(id),
 revision INTEGER NOT NULL DEFAULT 1, changed_by TEXT NOT NULL, changed_at TEXT NOT NULL
);
CREATE TABLE team_event (
 id INTEGER PRIMARY KEY AUTOINCREMENT, lead TEXT NOT NULL REFERENCES team_lead(id),
 conversation TEXT REFERENCES team_conversation(id), kind TEXT NOT NULL, actor TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX team_event_conversation ON team_event(conversation,id);
CREATE INDEX team_event_lead ON team_event(lead,id);
CREATE INDEX team_lead_member_account ON team_lead_member(account,active,lead);
CREATE INDEX team_participant_account ON team_participant(account,active,conversation);
CREATE TABLE team_request (
 account TEXT NOT NULL, generation INTEGER NOT NULL, request_id TEXT NOT NULL, payload_hash TEXT NOT NULL,
 response_json TEXT NOT NULL, PRIMARY KEY(account,generation,request_id)
);
CREATE TABLE sso_identity (
  issuer       TEXT NOT NULL,
  subject      TEXT NOT NULL,
  account      TEXT NOT NULL REFERENCES approver(name),
  email        TEXT,
  created_at   TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (issuer, subject)
);
CREATE INDEX sso_identity_account ON sso_identity (account);
CREATE TABLE web_session (
  id_hash          TEXT PRIMARY KEY,
  account          TEXT NOT NULL,
  csrf             TEXT NOT NULL,
  role             TEXT NOT NULL CHECK (role IN ('approver','viewer')),
  generation       INTEGER NOT NULL,
  created_at       INTEGER NOT NULL,
  last_seen        INTEGER NOT NULL,
  project          TEXT,
  project_revision INTEGER NOT NULL,
  sso_at           INTEGER,
  agent            TEXT,
  address          TEXT
, authority TEXT NOT NULL DEFAULT 'full' CHECK (authority IN ('full','local-owner')), local_generation INTEGER CHECK (local_generation IS NULL OR local_generation >= 1), key_epoch TEXT, key_hash TEXT, ${V233_SESSION_COLUMN});
CREATE INDEX web_session_account ON web_session (account);
CREATE TABLE approval_policy (
  repo            TEXT PRIMARY KEY,
  not_requester   INTEGER NOT NULL DEFAULT 0 CHECK (not_requester IN (0,1)),
  protect_project INTEGER NOT NULL DEFAULT 0 CHECK (protect_project IN (0,1)),
  protected_paths TEXT NOT NULL DEFAULT '[]',
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE TABLE scope_approval_vote (
  task_id  TEXT NOT NULL,
  digest   TEXT NOT NULL,
  approver TEXT NOT NULL,
  at       TEXT NOT NULL, proof TEXT,
  PRIMARY KEY (task_id, digest, approver)
);
CREATE TABLE scope_author (
  task_id TEXT NOT NULL,
  digest  TEXT NOT NULL,
  author  TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (task_id, digest, author)
);
CREATE TABLE ledger_seal (
  id   INTEGER PRIMARY KEY,
  prev TEXT NOT NULL,
  hash TEXT NOT NULL
);
CREATE TRIGGER ledger_seal_no_update BEFORE UPDATE ON ledger_seal
BEGIN SELECT RAISE(ABORT, 'the ledger chain is append-only'); END;
CREATE TRIGGER ledger_seal_no_delete BEFORE DELETE ON ledger_seal
BEGIN SELECT RAISE(ABORT, 'the ledger chain is append-only'); END;
CREATE TABLE ledger_checkpoint (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  through INTEGER NOT NULL,
  hash    TEXT NOT NULL,
  at      TEXT NOT NULL,
  by      TEXT NOT NULL
);
CREATE TRIGGER ledger_checkpoint_no_update BEFORE UPDATE ON ledger_checkpoint
BEGIN SELECT RAISE(ABORT, 'ledger checkpoints are append-only'); END;
CREATE TRIGGER ledger_checkpoint_no_delete BEFORE DELETE ON ledger_checkpoint
BEGIN SELECT RAISE(ABORT, 'ledger checkpoints are append-only'); END;
CREATE TABLE monitoring_status (
  sink        TEXT PRIMARY KEY,
  target      TEXT,
  through     INTEGER NOT NULL DEFAULT 0,
  sent        INTEGER NOT NULL DEFAULT 0,
  last_ok_at  TEXT,
  last_error  TEXT,
  last_error_at TEXT,
  failures    INTEGER NOT NULL DEFAULT 0,
  next_try_at TEXT,
  holder      TEXT,
  held_until  TEXT
);
CREATE TABLE run_spend (
  run         INTEGER PRIMARY KEY,
  microusd    INTEGER,
  source      TEXT NOT NULL CHECK (source IN ('reported', 'estimated', 'unpriced', 'subscription')),
  billing     TEXT NOT NULL CHECK (billing IN ('subscription', 'api-key')),
  -- 1 once the run's own evidence set it (a key it was given, what its CLI said); a later turn can only make it a key.
  billing_fixed INTEGER NOT NULL DEFAULT 0,
  price_model TEXT,
  input_usd   REAL,
  output_usd  REAL,
  priced_at   TEXT NOT NULL
);
CREATE TABLE budget (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  scope_kind  TEXT NOT NULL CHECK (scope_kind IN ('installation', 'project', 'person', 'subagent')),
  scope_key   TEXT NOT NULL,
  limit_microusd INTEGER NOT NULL CHECK (limit_microusd > 0),
  hard_stop   INTEGER NOT NULL DEFAULT 1,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  removed_by  TEXT,
  removed_at  TEXT
);
CREATE UNIQUE INDEX budget_live ON budget (scope_kind, scope_key) WHERE removed_at IS NULL;
CREATE TABLE provider_limit (
  provider       TEXT NOT NULL,
  window         TEXT NOT NULL,
  used_percent   REAL NOT NULL,
  window_minutes INTEGER,
  resets_at      TEXT,
  reached        INTEGER NOT NULL DEFAULT 0,
  plan           TEXT,
  observed_at    TEXT NOT NULL,
  PRIMARY KEY (provider, window)
);
${V200_PROVIDER_LIMIT_SAMPLE_DDL};
${V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL};
CREATE TABLE side_spend (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  kind      TEXT NOT NULL CHECK (kind IN ('draft')),
  repo      TEXT,
  provider  TEXT NOT NULL,
  model     TEXT,
  cost_usd  REAL,
  billing   TEXT NOT NULL CHECK (billing IN ('subscription', 'api-key')),
  at        TEXT NOT NULL
);
CREATE INDEX side_spend_at ON side_spend (at);
CREATE TABLE provider_account (
  provider    TEXT PRIMARY KEY,
  billing     TEXT NOT NULL CHECK (billing IN ('subscription', 'api-key')),
  observed_at TEXT NOT NULL
);
CREATE INDEX chat_turn_created ON chat_turn (created_at);
CREATE INDEX mate_turn_created ON mate_turn (created_at);
CREATE TABLE backup_settings (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  enabled     INTEGER NOT NULL DEFAULT 1,
  every_hours INTEGER NOT NULL DEFAULT 24,
  keep        INTEGER NOT NULL DEFAULT 7,
  folder      TEXT
);
CREATE TABLE backup_run (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger        TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
  started_at     TEXT NOT NULL,
  finished_at    TEXT,
  ok             INTEGER,
  file           TEXT,
  bytes          INTEGER,
  schema_version INTEGER,
  removed        INTEGER NOT NULL DEFAULT 0,
  error          TEXT
);
CREATE TABLE backup_lease (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  holder     TEXT,
  held_until TEXT
);
CREATE TABLE org_policy (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  providers_json TEXT,
  models_json    TEXT,
  tools_json     TEXT,
  ceiling        TEXT NOT NULL DEFAULT 'escalated' CHECK (ceiling IN ('safe', 'standard', 'escalated')),
  updated_by     TEXT NOT NULL,
  updated_at     TEXT NOT NULL
);
CREATE TABLE run_check (
  run         INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  status      TEXT CHECK (status IS NULL OR status IN ('passed', 'failed', 'not-run')),
  exit_code   INTEGER,
  suites_json TEXT NOT NULL DEFAULT '[]',
  release     INTEGER NOT NULL DEFAULT 0 CHECK (release IN (0, 1)),
  recorded_at TEXT,
  snapshot    TEXT,
  line        TEXT,
  final       INTEGER NOT NULL DEFAULT 0 CHECK (final IN (0, 1)),
  updated_at  TEXT,
  notified_at TEXT
);
CREATE INDEX run_check_release ON run_check (run DESC) WHERE release = 1;
CREATE TABLE workflow_recipe (
  id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision > 0),
  repo TEXT NOT NULL, document TEXT NOT NULL, digest TEXT NOT NULL,
  author TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(id, revision)
);
CREATE INDEX workflow_recipe_project ON workflow_recipe(repo, id, revision DESC);
CREATE TRIGGER workflow_recipe_no_update BEFORE UPDATE ON workflow_recipe
BEGIN SELECT RAISE(ABORT, 'recipe revisions are immutable'); END;
CREATE TRIGGER workflow_recipe_no_delete BEFORE DELETE ON workflow_recipe
BEGIN SELECT RAISE(ABORT, 'recipe revisions are immutable'); END;
CREATE TABLE workflow_preview (
  token TEXT PRIMARY KEY, actor TEXT NOT NULL, repo TEXT NOT NULL,
  document TEXT NOT NULL, digest TEXT NOT NULL, source TEXT NOT NULL,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL,
  task_id TEXT REFERENCES task(id), routine_id INTEGER,
  saved_id TEXT, saved_revision INTEGER, flow_id INTEGER,
  CHECK(task_id IS NULL OR routine_id IS NULL),
  FOREIGN KEY(saved_id, saved_revision) REFERENCES workflow_recipe(id, revision)
);
CREATE INDEX workflow_preview_project ON workflow_preview(repo, created_at DESC);
CREATE INDEX workflow_preview_source ON workflow_preview(repo, source, created_at DESC)
WHERE task_id IS NOT NULL OR routine_id IS NOT NULL;
CREATE TABLE plan_authorization (
  task_id TEXT PRIMARY KEY REFERENCES task(id),
  source_digest TEXT NOT NULL,
  scope_digest TEXT NOT NULL,
  mode_digest TEXT NOT NULL,
  signed_by TEXT NOT NULL,
  created_at TEXT NOT NULL
, basis TEXT NOT NULL DEFAULT 'mode' CHECK (basis IN ('mode', 'grant')));
CREATE INDEX incident_attention ON incident (run, id) WHERE resolved_at IS NULL;
CREATE INDEX task_ref_repo ON task_ref (repo, id);
CREATE INDEX work_family_parent ON task_ref (backend, revision_of, repo, id);
CREATE INDEX work_result ON run (task_ref, id DESC, role, outcome, head_revision, scope_digest, finished_at) WHERE finished_at IS NOT NULL AND role IN ('builder','scout');
CREATE INDEX work_spawned_run ON run (task_ref, id) WHERE provider_started_at IS NOT NULL;
CREATE INDEX work_unsettled_custody ON run_process (run) WHERE exited_at IS NULL AND container_empty_at IS NULL;
CREATE INDEX work_unfinished ON run (task_ref, id DESC) WHERE outcome IS NULL;
CREATE INDEX work_live_claim ON claim (task_ref, lease_generation DESC, expires_at) WHERE released_at IS NULL;
CREATE INDEX work_runner_claim ON claim (runner, expires_at) WHERE released_at IS NULL;
CREATE INDEX work_artifact_run ON artifact (run, created_at);
CREATE INDEX run_task_outcome ON run (task_ref, outcome, id DESC);
CREATE INDEX task_done_recent ON task (updated_at DESC, id DESC) WHERE state = 'done';
CREATE INDEX run_started ON run (started_at, id);
CREATE INDEX lead_status_task_run ON run (task_ref, id DESC);
CREATE UNIQUE INDEX diff_comment_source ON diff_comment (source_key) WHERE source_key IS NOT NULL;
CREATE INDEX task_steer_pending
  ON task_steer (task_ref, id) WHERE delivered_at IS NULL AND superseded_at IS NULL;
CREATE UNIQUE INDEX one_live_merge_blocker
  ON merge_blocker (publication) WHERE lifted_at IS NULL;
${V212_REVIEW_INDEXES.map(([, ddl]) => `${ddl};`).join("\n")}
CREATE UNIQUE INDEX one_correction_per_reviewer
  ON run (parent_run) WHERE role = 'reviewer' AND review_attempt IS NULL;
CREATE UNIQUE INDEX one_root_review_per_request
  ON review_request (reviewer_run) WHERE reviewer_run IS NOT NULL;
CREATE UNIQUE INDEX one_blocked_revision_per_task
  ON plan_revision (task_ref) WHERE status = 'blocked';
CREATE INDEX run_checkpoint_by_run ON run_checkpoint (run, id);
CREATE INDEX run_checkpoint_by_task ON run_checkpoint (task_ref, id);
CREATE INDEX "lead_session_live" ON "lead_session" (approver, ended_at);
CREATE INDEX "lead_thread_live" ON "lead_thread" (approver, closed_at);
CREATE INDEX "lead_message_thread" ON "lead_message" (thread, id);
CREATE UNIQUE INDEX "subagent_live" ON "subagent" (repo, handle) WHERE state <> 'removed';
CREATE INDEX "subagent_event_recent" ON "subagent_event" ("subagent", id);
CREATE INDEX "subagent_call_card" ON "subagent_call" (card, entry, id);
CREATE INDEX "subagent_turn_recent" ON "subagent_turn" ("subagent", at);
CREATE INDEX "subagent_call_recent" ON "subagent_call" ("subagent", id);
CREATE INDEX "subagent_memory_live" ON "subagent_memory" ("subagent", state, id);
CREATE INDEX "subagent_suggestion_action" ON "subagent_suggestion" ("subagent", tool, action, id);
CREATE INDEX "lead_proposal_thread" ON "lead_proposal" (thread, state);
CREATE INDEX "subagent_turn_at" ON "subagent_turn" (at);
CREATE INDEX "lead_thread_scope" ON "lead_thread" (approver, scope_kind, scope_key, closed_at);
CREATE UNIQUE INDEX "subagent_question_visit" ON "subagent_question" (card, entry) WHERE tool_call IS NULL AND suggestion IS NULL;
CREATE UNIQUE INDEX "subagent_question_suggestion" ON "subagent_question" (suggestion) WHERE suggestion IS NOT NULL;
CREATE UNIQUE INDEX "subagent_question_call" ON "subagent_question" (tool_call) WHERE tool_call IS NOT NULL;
CREATE INDEX "subagent_question_open" ON "subagent_question" (card, entry, state);
CREATE TABLE run_process_summary (
  run               INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  witnesses         INTEGER NOT NULL CHECK (witnesses > 0),
  process_groups    INTEGER NOT NULL,
  first_observed_at TEXT NOT NULL,
  last_observed_at  TEXT NOT NULL,
  last_exited_at    TEXT NOT NULL,
  settled_at        TEXT NOT NULL
);
CREATE TABLE project_identity_carry (
 id INTEGER PRIMARY KEY, repo TEXT NOT NULL, from_identity TEXT NOT NULL, to_identity TEXT NOT NULL,
 actor TEXT NOT NULL, at TEXT NOT NULL, how TEXT NOT NULL CHECK(how IN ('automatic','approver')),
 UNIQUE(repo,from_identity,to_identity)
);
CREATE TRIGGER project_identity_carry_no_update BEFORE UPDATE ON project_identity_carry BEGIN SELECT RAISE(ABORT,'Project identity history is immutable'); END;
CREATE TRIGGER project_identity_carry_no_delete BEFORE DELETE ON project_identity_carry BEGIN SELECT RAISE(ABORT,'Project identity history is immutable'); END;
CREATE TABLE chat_binding (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id INTEGER NOT NULL, installation TEXT NOT NULL, team TEXT NOT NULL, app TEXT NOT NULL,
 member TEXT NOT NULL, channel TEXT NOT NULL, approver TEXT NOT NULL, generation INTEGER NOT NULL,
 created TEXT NOT NULL, created_by TEXT, pair_event TEXT, revoked TEXT, revoked_by TEXT,
 PRIMARY KEY (provider, id)
);
CREATE UNIQUE INDEX chat_binding_live ON chat_binding(provider, installation, member) WHERE revoked IS NULL;
CREATE INDEX chat_binding_approver ON chat_binding(provider, approver) WHERE revoked IS NULL;
CREATE TABLE chat_pair (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), hash TEXT NOT NULL, installation TEXT, approver TEXT NOT NULL, generation INTEGER NOT NULL,
 created TEXT, created_by TEXT, expires TEXT NOT NULL, consumed TEXT, consumed_channel TEXT, consumed_member TEXT, consumed_event TEXT,
 PRIMARY KEY (provider, hash)
);
CREATE TABLE chat_event (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id TEXT NOT NULL, installation TEXT NOT NULL, binding INTEGER,
 kind TEXT NOT NULL CHECK (kind IN ('message','action','pair','notice','update')),
 channel TEXT NOT NULL, member TEXT NOT NULL, ts TEXT NOT NULL, thread TEXT NOT NULL,
 payload TEXT NOT NULL, created TEXT NOT NULL, session INTEGER,
 state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','done','failed','dropped')),
 next_at TEXT, problem TEXT, claim_owner TEXT, claim_until TEXT, attempts INTEGER NOT NULL DEFAULT 0,
 turn INTEGER, started TEXT, finished TEXT, result TEXT, reply TEXT,
 PRIMARY KEY (provider, id),
 FOREIGN KEY (provider, binding) REFERENCES chat_binding(provider, id)
);
CREATE INDEX chat_event_pending ON chat_event(provider, installation, state, next_at);
CREATE INDEX chat_event_binding ON chat_event(provider, binding, state);
CREATE TABLE chat_part (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id INTEGER NOT NULL, event TEXT NOT NULL, ordinal INTEGER NOT NULL, payload TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','dropped')),
 message TEXT, file TEXT, uploaded INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 uncertain INTEGER NOT NULL DEFAULT 0, next_at TEXT, problem TEXT, created TEXT NOT NULL, sent TEXT,
 PRIMARY KEY (provider, id), UNIQUE (provider, event, ordinal),
 FOREIGN KEY (provider, event) REFERENCES chat_event(provider, id)
);
CREATE INDEX chat_part_pending ON chat_part(provider, state, next_at);
CREATE INDEX chat_part_message ON chat_part(provider, message);
CREATE TABLE chat_action (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), token TEXT NOT NULL, part INTEGER, binding INTEGER, chat TEXT, message TEXT,
 proposal INTEGER REFERENCES lead_proposal(id) ON DELETE CASCADE,
 decision INTEGER REFERENCES decision(id) ON DELETE CASCADE, option_id TEXT, note_digest TEXT,
 phase TEXT NOT NULL CHECK (phase IN ('confirm','dismiss','yes','cancel','choose')),
 created TEXT, expires TEXT, consumed TEXT,
 PRIMARY KEY (provider, token),
 CHECK ((proposal IS NULL) <> (decision IS NULL)),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id)
);
CREATE INDEX chat_action_part ON chat_action(provider, part);
CREATE INDEX chat_action_proposal ON chat_action(proposal);
CREATE INDEX chat_action_decision ON chat_action(decision);
CREATE TABLE chat_progress (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), binding INTEGER NOT NULL, run INTEGER NOT NULL REFERENCES run(id), part INTEGER NOT NULL, digest TEXT NOT NULL,
 PRIMARY KEY (provider, binding, run),
 FOREIGN KEY (provider, binding) REFERENCES chat_binding(provider, id),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id)
);
CREATE TABLE chat_runtime (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), installation TEXT NOT NULL, owner TEXT, lease_until TEXT, generation INTEGER NOT NULL DEFAULT 0,
 cursor INTEGER NOT NULL DEFAULT 0, heartbeat TEXT, connected TEXT, problem TEXT, retry_at TEXT,
 notification INTEGER NOT NULL DEFAULT 0, push_url TEXT, push_at TEXT, push_problem TEXT,
 PRIMARY KEY (provider, installation)
);
CREATE TABLE chat_room (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id INTEGER NOT NULL, installation TEXT NOT NULL, chat TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('group','private')), conversation TEXT NOT NULL REFERENCES team_conversation(id),
 binding INTEGER NOT NULL, bound_by TEXT NOT NULL, bound TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0,
 revoked TEXT, revoked_by TEXT,
 PRIMARY KEY (provider, id),
 FOREIGN KEY (provider, binding) REFERENCES chat_binding(provider, id)
);
CREATE UNIQUE INDEX chat_room_live ON chat_room(provider, installation, chat) WHERE revoked IS NULL;
CREATE UNIQUE INDEX chat_room_group ON chat_room(provider, conversation) WHERE revoked IS NULL AND kind = 'group';
CREATE TABLE chat_meta (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), installation TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, updated TEXT NOT NULL,
 PRIMARY KEY (provider, installation, key)
);
CREATE TABLE chat_flow_action (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), token TEXT NOT NULL, part INTEGER, binding INTEGER, chat TEXT, message TEXT,
 card INTEGER NOT NULL REFERENCES flow_card(id), entry INTEGER NOT NULL,
 action TEXT NOT NULL CHECK (action IN ('approve','edit','send-back','yes','cancel')),
 created TEXT, expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, token),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id)
);
CREATE INDEX chat_flow_action_visit ON chat_flow_action(card, entry);
CREATE INDEX chat_flow_action_part ON chat_flow_action(provider, part);
CREATE TABLE chat_flow_prompt (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id INTEGER NOT NULL, binding INTEGER NOT NULL, chat TEXT, message TEXT,
 card INTEGER NOT NULL REFERENCES flow_card(id), entry INTEGER NOT NULL,
 mode TEXT NOT NULL CHECK (mode IN ('edit','send-back')), created TEXT NOT NULL, expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, id)
);
CREATE INDEX chat_flow_prompt_open ON chat_flow_prompt(provider, binding, consumed);
CREATE UNIQUE INDEX chat_flow_prompt_message ON chat_flow_prompt(provider, chat, message) WHERE message IS NOT NULL;
CREATE TABLE chat_flow_choice (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), token TEXT NOT NULL, part INTEGER, binding INTEGER, chat TEXT, message TEXT,
 card INTEGER NOT NULL REFERENCES flow_card(id), entry INTEGER NOT NULL,
 choice INTEGER NOT NULL, label TEXT NOT NULL, created TEXT, expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, token),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id)
);
CREATE INDEX chat_flow_choice_visit ON chat_flow_choice(card, entry);
CREATE INDEX chat_flow_choice_part ON chat_flow_choice(provider, part);
CREATE TABLE chat_flow_note (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), token TEXT NOT NULL, part INTEGER NOT NULL,
 card INTEGER NOT NULL REFERENCES flow_card(id), entry INTEGER NOT NULL,
 held TEXT NOT NULL, words TEXT, answer TEXT NOT NULL CHECK (answer IN ('yes','no')), expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, token),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id)
);
CREATE INDEX chat_flow_note_visit ON chat_flow_note(card, entry);
CREATE TABLE chat_question_action (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), token TEXT NOT NULL, part INTEGER, binding INTEGER, chat TEXT, message TEXT,
 question INTEGER NOT NULL REFERENCES subagent_question(id), choice TEXT, created TEXT, expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, token),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id)
);
CREATE INDEX chat_question_action_question ON chat_question_action(question);
CREATE TABLE chat_question_prompt (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id INTEGER NOT NULL, binding INTEGER NOT NULL, chat TEXT, message TEXT,
 question INTEGER NOT NULL REFERENCES subagent_question(id), created TEXT NOT NULL, expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, id)
);
CREATE INDEX chat_question_prompt_open ON chat_question_prompt(provider, binding, consumed);
CREATE UNIQUE INDEX chat_question_prompt_message ON chat_question_prompt(provider, chat, message) WHERE message IS NOT NULL;
CREATE TABLE chat_ask_action (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), token TEXT NOT NULL, part INTEGER NOT NULL, turn INTEGER NOT NULL, choice INTEGER, expires TEXT NOT NULL, consumed TEXT,
 PRIMARY KEY (provider, token),
 FOREIGN KEY (provider, part) REFERENCES chat_part(provider, id) ON DELETE CASCADE
);
CREATE INDEX chat_ask_action_turn ON chat_ask_action(turn);
CREATE TABLE chat_message_ref (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), binding INTEGER NOT NULL, chat TEXT NOT NULL, message TEXT NOT NULL,
 kind TEXT NOT NULL CHECK (kind IN ('notification','decision','task')),
 notification INTEGER REFERENCES notification(id), destination TEXT, project TEXT,
 task_ref INTEGER REFERENCES task_ref(id), task_id TEXT, run INTEGER,
 decision INTEGER REFERENCES decision(id) ON DELETE CASCADE, created TEXT NOT NULL,
 CHECK ((kind = 'notification') = (notification IS NOT NULL AND destination IS NOT NULL)),
 CHECK ((kind = 'decision') = (decision IS NOT NULL)),
 CHECK (kind <> 'task' OR task_id IS NOT NULL)
);
CREATE UNIQUE INDEX chat_message_ref_notification ON chat_message_ref(provider, binding, chat, message, notification) WHERE kind = 'notification';
CREATE UNIQUE INDEX chat_message_ref_one ON chat_message_ref(provider, binding, chat, message, kind) WHERE kind <> 'notification';
CREATE INDEX chat_message_ref_destination ON chat_message_ref(destination, notification);
CREATE INDEX chat_message_ref_task ON chat_message_ref(destination, task_ref) WHERE kind = 'notification';
CREATE TABLE chat_note_draft (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), id INTEGER NOT NULL, binding INTEGER NOT NULL,
 decision INTEGER NOT NULL REFERENCES decision(id) ON DELETE CASCADE, event INTEGER NOT NULL,
 message TEXT NOT NULL, reply_to TEXT NOT NULL, note TEXT NOT NULL,
 state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','armed','superseded','consumed','discarded')),
 created TEXT NOT NULL, expires TEXT NOT NULL,
 PRIMARY KEY (provider, id),
 FOREIGN KEY (provider, binding) REFERENCES chat_binding(provider, id)
);
CREATE UNIQUE INDEX chat_note_draft_live ON chat_note_draft(provider, binding, decision) WHERE state IN ('pending','armed');
CREATE TABLE chat_digest (
 provider TEXT NOT NULL CHECK (provider IN ('telegram','slack','discord','teams')), every_ms INTEGER, set_by TEXT, set_at TEXT, last_sent_at TEXT,
 PRIMARY KEY (provider)
);
CREATE TABLE oauth_client (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  redirect_json TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  source_hash   TEXT NOT NULL
);
CREATE INDEX oauth_client_source ON oauth_client (source_hash);
CREATE TABLE oauth_code (
  hash         TEXT PRIMARY KEY,
  client       TEXT NOT NULL REFERENCES oauth_client(id),
  account      TEXT NOT NULL,
  generation   INTEGER NOT NULL,
  access       TEXT NOT NULL CHECK (access IN ('read','act')),
  projects_json TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource     TEXT NOT NULL,
  challenge    TEXT NOT NULL,
  expires_at   TEXT NOT NULL,
  used_at      TEXT,
  token        TEXT
);
CREATE TABLE oauth_grant (
  token              TEXT PRIMARY KEY REFERENCES credential(id),
  client             TEXT NOT NULL REFERENCES oauth_client(id),
  account            TEXT NOT NULL,
  generation         INTEGER NOT NULL,
  projects_json      TEXT NOT NULL,
  resource           TEXT NOT NULL,
  access_expires_at  TEXT NOT NULL,
  renew_hash       TEXT NOT NULL
);
CREATE INDEX oauth_grant_client ON oauth_grant (client);
CREATE TABLE oauth_refresh (
  token TEXT NOT NULL REFERENCES oauth_grant(token),
  hash  TEXT NOT NULL,
  PRIMARY KEY (token, hash)
);
CREATE TABLE integration_check (
  key         TEXT PRIMARY KEY,
  outcome     TEXT NOT NULL CHECK (outcome IN ('ok', 'failed', 'absent')),
  account     TEXT,
  detail      TEXT,
  problem     TEXT,
  checked_at  TEXT NOT NULL,
  ok_at       TEXT,
  error       TEXT,
  error_at    TEXT
);
CREATE TABLE tool_secret_key (
  id      INTEGER PRIMARY KEY CHECK (id = 1),
  digest  TEXT NOT NULL CHECK (length(digest) = 64),
  made_at TEXT NOT NULL
);
CREATE TABLE tool_secret_legacy (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  dir        TEXT,
  decided_at TEXT NOT NULL
);
CREATE TABLE lead_ask (
  turn         INTEGER PRIMARY KEY REFERENCES mate_turn(id) ON DELETE CASCADE,
  thread       INTEGER NOT NULL REFERENCES lead_thread(id) ON DELETE CASCADE,
  question     TEXT NOT NULL,
  options_json TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX lead_ask_thread ON lead_ask (thread, turn);
CREATE TABLE chat_decide_action (
  token       TEXT PRIMARY KEY,
  channel     TEXT NOT NULL,
  binding     INTEGER NOT NULL,
  chat        TEXT NOT NULL,
  message     TEXT,
  act         TEXT NOT NULL CHECK (act IN ('accept','changes','retry','approve','not-now','merge')),
  phase       TEXT NOT NULL CHECK (phase IN ('offer','yes','cancel')),
  task_id     TEXT NOT NULL,
  run         INTEGER,
  digest      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX chat_decide_action_message ON chat_decide_action (channel, chat, message);
CREATE TABLE chat_decide_prompt (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  channel     TEXT NOT NULL,
  binding     INTEGER NOT NULL,
  chat        TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  run         INTEGER NOT NULL,
  digest      TEXT NOT NULL,
  message     TEXT,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX chat_decide_prompt_open ON chat_decide_prompt (channel, binding, consumed_at);
CREATE TABLE chat_approval_setting (
  approver             TEXT NOT NULL,
  scope                TEXT NOT NULL,
  enabled              INTEGER NOT NULL CHECK (enabled IN (0,1)),
  full_access          INTEGER NOT NULL DEFAULT 0 CHECK (full_access IN (0,1)),
  attempt_cap_microusd INTEGER CHECK (attempt_cap_microusd IS NULL OR attempt_cap_microusd >= 0),
  generation           INTEGER NOT NULL,
  digest               TEXT NOT NULL,
  updated_by           TEXT NOT NULL,
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (approver, scope)
);
CREATE TABLE live_detail_setting (
  repo       TEXT PRIMARY KEY,
  commands   INTEGER NOT NULL CHECK (commands IN (0,1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE steer_note_run (
  note INTEGER NOT NULL REFERENCES task_steer(id) ON DELETE CASCADE,
  run  INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  how  TEXT NOT NULL CHECK (how IN ('attached','mailed','read')),
  at   TEXT NOT NULL,
  PRIMARY KEY (note, run, how)
);
CREATE INDEX steer_note_run_by_run ON steer_note_run (run, note);
CREATE TABLE run_activity (
  run  INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('session','message','edit','command','read','search','lookup','plan','delegate','tool')),
  at   TEXT NOT NULL
);
CREATE TABLE branch_base_move (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref  INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  branch    TEXT NOT NULL,
  from_rev  TEXT NOT NULL,
  to_rev    TEXT NOT NULL,
  after_run INTEGER NOT NULL,
  moved_at  TEXT NOT NULL
);
CREATE INDEX branch_base_move_branch ON branch_base_move (task_ref, branch, id);
CREATE TABLE agent_turn (
  id          INTEGER PRIMARY KEY,
  run         INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  attempt_key TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('busy','idle','crashed')),
  at          TEXT NOT NULL
);
CREATE INDEX agent_turn_run ON agent_turn (run, id);
CREATE TABLE agent_now (
  task_ref         INTEGER PRIMARY KEY REFERENCES task_ref(id) ON DELETE CASCADE,
  run              INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  attempt_key      TEXT NOT NULL,
  state            TEXT NOT NULL CHECK (state IN ('busy','idle','crashed')),
  state_at         TEXT NOT NULL,
  transcript_bytes INTEGER NOT NULL DEFAULT 0,
  transcript_at    TEXT NOT NULL,
  stuck_at         TEXT,
  said             TEXT CHECK (said IN ('working','blocked','done')),
  said_note        TEXT,
  said_at          TEXT,
  status_offset    INTEGER NOT NULL DEFAULT 0,
  diff_files       INTEGER,
  diff_at          TEXT
, tool_kind TEXT, tool_at TEXT, question_note TEXT, paged_at TEXT, paged_upto INTEGER, ${V230_COLUMNS.join(", ")});
CREATE TABLE agent_question (
  id          INTEGER PRIMARY KEY,
  run         INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_ref    INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  attempt_key TEXT NOT NULL,
  key         TEXT NOT NULL,
  question    TEXT NOT NULL,
  asked_at    TEXT NOT NULL,
  closed_at   TEXT,
  closed_how  TEXT CHECK (closed_how IN ('answered','ended')),
  answer_note INTEGER REFERENCES task_steer(id),
  answered_by TEXT,
  UNIQUE (run, key)
);
CREATE INDEX agent_question_open ON agent_question (task_ref) WHERE closed_at IS NULL;
CREATE TABLE agent_seen (
  account TEXT NOT NULL,
  run     INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (account, run)
);
CREATE TABLE agent_view (
  view       TEXT PRIMARY KEY,
  account    TEXT NOT NULL,
  run        INTEGER NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX agent_view_run ON agent_view (run, account);
CREATE INDEX agent_board_open ON run (task_ref, id) WHERE role = 'builder' AND outcome IS NULL;
CREATE INDEX agent_board_recent ON run (finished_at, task_ref, id) WHERE role = 'builder' AND outcome IS NOT NULL;
CREATE INDEX agent_board_repair ON run (parent_run, id) WHERE role = 'repair';
CREATE TABLE flow_send (
  card         INTEGER NOT NULL REFERENCES flow_card(id),
  entry        INTEGER NOT NULL,
  stage        TEXT NOT NULL,
  person       TEXT NOT NULL,
  content_json TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (card, entry)
);
CREATE TABLE provider_auth_pause (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  provider    TEXT NOT NULL,
  ordinal     INTEGER NOT NULL,
  auth_mode   TEXT NOT NULL DEFAULT 'subscription' CHECK (auth_mode IN ('subscription', 'api-key', 'agent-login')),
  opened_at   TEXT NOT NULL,
  first_run   INTEGER,
  task_ref    INTEGER,
  runs        INTEGER NOT NULL DEFAULT 1,
  -- 1 once a sign-in probe during this pause said the provider is signed out:
  -- only a probe that then sees it signed in again may lift the pause.
  probe_saw_out INTEGER NOT NULL DEFAULT 0,
  lifted_at   TEXT,
  lifted_by   TEXT,
  lifted_how  TEXT CHECK (lifted_how IS NULL OR lifted_how IN ('run', 'probe', 'person')),
  resumed     INTEGER,
  -- The last task let through as a trial while paused: a sign-in check can
  -- say "logged in" for a session that no longer works, so a real run decides.
  last_trial_at TEXT,
  UNIQUE (provider, ordinal)
);
CREATE UNIQUE INDEX provider_auth_pause_open ON provider_auth_pause (provider) WHERE lifted_at IS NULL;
CREATE TABLE request_budget_limit (
  target          TEXT PRIMARY KEY CHECK (target = '*' OR (length(target) = 12 AND target NOT GLOB '*[^0-9a-f]*')),
  read_per_minute INTEGER CHECK (read_per_minute IS NULL OR read_per_minute BETWEEN 1 AND 600),
  act_per_minute  INTEGER CHECK (act_per_minute IS NULL OR act_per_minute BETWEEN 1 AND 600),
  per_day         INTEGER CHECK (per_day IS NULL OR per_day BETWEEN 1 AND 100000),
  set_by          TEXT NOT NULL,
  set_at          TEXT NOT NULL
);
CREATE TABLE request_budget_usage (
  token_id  TEXT PRIMARY KEY,
  minute    TEXT NOT NULL,
  day       TEXT NOT NULL,
  noted     TEXT NOT NULL,
  saved_at  INTEGER NOT NULL
);
CREATE TABLE "phase_tier_config" (
  scope      TEXT NOT NULL,
  phase      TEXT NOT NULL CHECK (phase IN ('plan','build','repair','review')),
  tier       TEXT NOT NULL CHECK (tier IN ('light','strong')),
  provider   TEXT NOT NULL CHECK (${V196_PROVIDER_CHECK}),
  model      TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL, ${V236_EFFORT_COLUMN},
  PRIMARY KEY (scope, phase, tier)
);
CREATE TABLE phase_tier_alternate (
  scope      TEXT NOT NULL,
  phase      TEXT NOT NULL CHECK (phase IN ('plan','build')),
  tier       TEXT NOT NULL CHECK (tier IN ('light','routine','strong')),
  provider   TEXT NOT NULL CHECK (${V196_PROVIDER_CHECK}),
  model      TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  PRIMARY KEY (scope, phase, tier, provider)
);
CREATE TABLE "quota" (
  runner      TEXT NOT NULL,
  provider    TEXT NOT NULL,
  scope       TEXT NOT NULL DEFAULT '',
  -- v30 (fallback chains): quota identity must distinguish a subscription
  -- from an API key, else exhausting a claude subscription would wrongly
  -- block a claude api-key fallback. auth_mode + a stable NON-SECRET
  -- credential fingerprint join the key. Defaults keep every pre-v30 row
  -- identical (mode 'subscription', empty fp) since that is what they were.
  auth_mode   TEXT NOT NULL DEFAULT 'subscription' CHECK (auth_mode IN ('subscription','api-key','agent-login')),
  credential_fp TEXT NOT NULL DEFAULT '',
  state       TEXT NOT NULL CHECK (state IN ('exhausted','half-open')),
  reason      TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  reset_at    TEXT,
  PRIMARY KEY (runner, provider, scope, auth_mode, credential_fp)
);
CREATE TABLE acp_attestation (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  provider            TEXT NOT NULL CHECK (${V195_ACP_PROVIDER_CHECK}),
  runner              TEXT NOT NULL,
  conformance_version INTEGER NOT NULL,
  launch_json         TEXT NOT NULL,
  agent_name          TEXT NOT NULL,
  agent_version       TEXT NOT NULL,
  cli_version         TEXT NOT NULL,
  models_json         TEXT NOT NULL,
  checks_json         TEXT NOT NULL,
  recorded_at         TEXT NOT NULL,
  recorded_by         TEXT NOT NULL,
  revoked_at          TEXT,
  revoked_by          TEXT
);
CREATE UNIQUE INDEX acp_attestation_live ON acp_attestation (provider, runner) WHERE revoked_at IS NULL;
CREATE TABLE acp_billing (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  provider  TEXT NOT NULL CHECK (${V195_ACP_PROVIDER_CHECK}),
  runner    TEXT NOT NULL,
  model     TEXT NOT NULL,
  kind      TEXT NOT NULL CHECK (kind IN ('metered','plan')),
  set_at    TEXT NOT NULL,
  set_by    TEXT NOT NULL
);
CREATE INDEX acp_billing_by ON acp_billing (provider, runner, model, id);
${V198_ACP_CHECK_REQUEST_DDL};
CREATE UNIQUE INDEX acp_check_running ON acp_check_request (runner) WHERE state = 'running';
CREATE TABLE review_switch (
  repo        TEXT PRIMARY KEY,
  enabled     INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  changed_by  TEXT NOT NULL,
  changed_at  TEXT NOT NULL
);
CREATE TABLE build_review (
  run           INTEGER PRIMARY KEY,
  task_id       TEXT NOT NULL,
  repo          TEXT NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('pending', 'reviewed', 'not-reviewed')),
  request       INTEGER,
  reviewer_run  INTEGER,
  findings_json TEXT,
  reason        TEXT,
  sent_back_as  TEXT,
  queued_at     TEXT NOT NULL,
  finished_at   TEXT
);
CREATE INDEX build_review_pending ON build_review (repo) WHERE state = 'pending';
CREATE INDEX build_review_sent_back ON build_review (sent_back_as) WHERE sent_back_as IS NOT NULL;
CREATE TABLE "retention_setting" (
  kind       TEXT PRIMARY KEY CHECK (kind IN ('evidence', 'checkouts', 'chat', 'notifications')),
  -- NULL is forever; a row only exists once someone chose.
  days       INTEGER CHECK (days IS NULL OR (days >= 1 AND days <= 3650)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE checkout_cleanup_setting (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  cleanup    TEXT NOT NULL CHECK (cleanup IN ('finished', '2d', '7d', 'never')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
, idle TEXT CHECK (${V214_IDLE_CHECK}), ${V214_LOW_DISK_COLUMN});
CREATE TABLE storage_sweep (
  id     INTEGER PRIMARY KEY,
  at     TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('automatic', 'manual')),
  actor  TEXT NOT NULL,
  result TEXT NOT NULL
);
${V216_LANDED_CLEANUP_DDL};
CREATE UNIQUE INDEX landed_cleanup_result ON landed_cleanup(run_id) WHERE run_id IS NOT NULL;
${V216_LANDED_CLEANUP_TASK_INDEX_DDL};
CREATE TABLE landed_cleanup_item (
  id      INTEGER PRIMARY KEY,
  cleanup INTEGER NOT NULL REFERENCES landed_cleanup(id) ON DELETE CASCADE,
  kind    TEXT NOT NULL CHECK (kind IN ('checkout', 'branch')),
  repo    TEXT NOT NULL,
  target  TEXT NOT NULL,
  expect  TEXT NOT NULL,
  state   TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'done', 'kept')),
  why     TEXT,
  done_at TEXT
);
CREATE UNIQUE INDEX landed_cleanup_pending ON landed_cleanup_item(kind, repo, target) WHERE state = 'pending';
CREATE INDEX landed_cleanup_item_of ON landed_cleanup_item(cleanup, state);
CREATE TABLE notification_preference (
  account    TEXT PRIMARY KEY,
  mode       TEXT NOT NULL DEFAULT 'quiet' CHECK (mode IN ('quiet', 'all')),
  digest_at  TEXT CHECK (digest_at IS NULL OR (length(digest_at) = 5 AND digest_at GLOB '[0-2][0-9]:[0-5][0-9]')),
  digest_on  TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  screenshots TEXT NOT NULL DEFAULT 'off' CHECK (screenshots IN ('off', 'first', 'all'))
);
CREATE TABLE chat_card (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  destination TEXT NOT NULL,
  anchor_at   TEXT NOT NULL,
  message     TEXT,
  digest      TEXT,
  created_at  TEXT NOT NULL
);
CREATE INDEX chat_card_destination ON chat_card(destination, anchor_at);
CREATE TABLE chat_card_task (
  destination TEXT NOT NULL,
  task_ref    INTEGER NOT NULL,
  card        INTEGER NOT NULL REFERENCES chat_card(id),
  joined_at   TEXT NOT NULL,
  PRIMARY KEY (destination, task_ref)
);
CREATE INDEX chat_card_task_card ON chat_card_task(card);
CREATE TABLE chat_batch (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  destination TEXT NOT NULL,
  opened_at   TEXT NOT NULL,
  message     TEXT,
  digest      TEXT
);
CREATE INDEX chat_batch_destination ON chat_batch(destination, opened_at);
CREATE TABLE chat_batch_item (
  batch     INTEGER NOT NULL REFERENCES chat_batch(id),
  task_ref  INTEGER NOT NULL,
  run       INTEGER,
  joined_at TEXT NOT NULL, notification INTEGER,
  PRIMARY KEY (batch, task_ref)
);
CREATE TABLE result_shot_sent (
  destination TEXT NOT NULL,
  run         INTEGER NOT NULL,
  artifact    INTEGER NOT NULL,
  sent_at     TEXT NOT NULL,
  PRIMARY KEY (destination, run, artifact)
);
CREATE TABLE task_act (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref INTEGER NOT NULL,
  act      TEXT NOT NULL CHECK (act IN ('filed', 'approved', 'cancelled', 'completed', 'asked')),
  account  TEXT NOT NULL,
  lead     INTEGER NOT NULL DEFAULT 0 CHECK (lead IN (0, 1)),
  person   TEXT,
  why      TEXT,
  at       TEXT NOT NULL
);
CREATE INDEX task_act_task ON task_act (task_ref, id);
CREATE TABLE notification_actor (
  notification INTEGER PRIMARY KEY REFERENCES notification(id) ON DELETE CASCADE,
  account      TEXT NOT NULL,
  lead         INTEGER NOT NULL DEFAULT 0 CHECK (lead IN (0, 1))
);
CREATE TABLE task_replacement (
  task_ref  INTEGER PRIMARY KEY,
  successor TEXT NOT NULL,
  by        TEXT,
  at        TEXT NOT NULL
);
CREATE TABLE project_mute (
  account TEXT NOT NULL,
  repo    TEXT NOT NULL,
  at      TEXT NOT NULL,
  PRIMARY KEY (account, repo)
);
CREATE TABLE lead_config (
  account    TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  persona    TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  about_json TEXT NOT NULL DEFAULT '[]'
, ${V234_LIVE_COLUMN});
CREATE TABLE lead_commitment (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  owner          TEXT NOT NULL,
  repo           TEXT,
  thread         INTEGER NOT NULL,
  turn           INTEGER,
  channel        TEXT NOT NULL DEFAULT 'chat',
  what           TEXT NOT NULL,
  condition_json TEXT NOT NULL,
  check_at       TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  state          TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'done', 'cancelled', 'expired')),
  created_at     TEXT NOT NULL,
  checked_at     TEXT,
  closed_at      TEXT,
  closed_by      TEXT,
  outcome        TEXT
);
CREATE INDEX lead_commitment_due ON lead_commitment (state, check_at);
CREATE INDEX lead_commitment_owner ON lead_commitment (owner, state, id);
CREATE TABLE lead_sweep (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  owner        TEXT NOT NULL,
  thread       INTEGER,
  repo         TEXT NOT NULL,
  title        TEXT NOT NULL,
  brief        TEXT NOT NULL,
  max_parallel INTEGER NOT NULL CHECK (max_parallel BETWEEN 1 AND 16),
  proposal     INTEGER UNIQUE,
  created_at   TEXT NOT NULL
);
CREATE TABLE lead_sweep_task (
  sweep     INTEGER NOT NULL REFERENCES lead_sweep(id),
  root_task TEXT NOT NULL UNIQUE,
  ordinal   INTEGER NOT NULL,
  label     TEXT NOT NULL,
  PRIMARY KEY (sweep, ordinal)
);
CREATE TABLE "action_ledger" (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, actor TEXT NOT NULL, repo TEXT,
  task_id TEXT, run_id INTEGER,
  action TEXT NOT NULL, outcome TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('work','request','access','sign-in','policy','api','mcp','computer')),
  detail TEXT
);
CREATE TABLE pull_request_follow (
  publication   INTEGER PRIMARY KEY REFERENCES publication(id) ON DELETE CASCADE,
  revisions     INTEGER NOT NULL DEFAULT 0 CHECK (revisions >= 0),
  red_head      TEXT,
  revision_task TEXT,
  asked_head    TEXT,
  ready_head    TEXT,
  merge_commit  TEXT,
  merge_method  TEXT CHECK (merge_method IS NULL OR merge_method IN ('squash','merge','rebase')),
  merged_by     TEXT,
  merged_at     TEXT,
  merge_error   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
, flow_card INTEGER REFERENCES flow_card(id));
CREATE INDEX action_ledger_project ON action_ledger(repo, id DESC);
CREATE INDEX action_ledger_actor ON action_ledger(actor, id DESC);
CREATE TRIGGER action_ledger_no_update BEFORE UPDATE ON action_ledger
BEGIN SELECT RAISE(ABORT, 'action history is append-only'); END;
CREATE TRIGGER action_ledger_no_delete BEFORE DELETE ON action_ledger
BEGIN SELECT RAISE(ABORT, 'action history is append-only'); END;
CREATE TABLE task_source (
  task_id     TEXT PRIMARY KEY,
  flow        INTEGER NOT NULL,
  card        INTEGER NOT NULL,
  card_entry  INTEGER NOT NULL,
  source_json TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE TRIGGER task_source_immutable BEFORE UPDATE ON task_source
BEGIN
  SELECT RAISE(ABORT, 'a task source is immutable');
END;
CREATE INDEX flow_trigger_event_accepted ON flow_trigger_event (trigger, accepted_at);
CREATE TABLE console_instance (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  secret     TEXT NOT NULL,
  pid        INTEGER NOT NULL,
  port       INTEGER NOT NULL,
  build      TEXT NOT NULL,
  socket     TEXT NOT NULL,
  started_at TEXT NOT NULL
, key_epoch TEXT, cu_socket TEXT);
CREATE INDEX lead_message_history ON lead_message (thread, pending, id);
CREATE TABLE lead_queue (
  message             INTEGER PRIMARY KEY REFERENCES lead_message(id) ON DELETE CASCADE,
  thread              INTEGER NOT NULL REFERENCES lead_thread(id) ON DELETE CASCADE,
  approver            TEXT NOT NULL,
  approver_generation INTEGER NOT NULL,
  session             INTEGER NOT NULL,
  ceiling_digest      TEXT NOT NULL,
  request_id          TEXT NOT NULL,
  payload_hash        TEXT NOT NULL,
  context_json        TEXT,
  status              TEXT NOT NULL CHECK (status IN ('queued','running','answered','failed','cancelled','uncertain')),
  revision            INTEGER NOT NULL DEFAULT 1,
  generation          INTEGER NOT NULL DEFAULT 0,
  runner              TEXT,
  claimed_at          TEXT,
  turn_id             INTEGER REFERENCES mate_turn(id),
  error               TEXT,
  created_at          TEXT NOT NULL,
  settled_at          TEXT, origin TEXT NOT NULL DEFAULT 'console' CHECK (origin IN ('console', 'phone')),
  UNIQUE (session, request_id)
);
CREATE INDEX lead_queue_backlog ON lead_queue (approver, status, message);
CREATE UNIQUE INDEX lead_queue_one_running ON lead_queue (approver) WHERE status = 'running';
CREATE INDEX lead_queue_admitted ON lead_queue (turn_id) WHERE turn_id IS NOT NULL;
CREATE INDEX team_message_admitted ON team_message (turn_id) WHERE turn_id IS NOT NULL;
CREATE TABLE run_efficiency (
  run             INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  parser_version  INTEGER NOT NULL,
  steps           TEXT NOT NULL CHECK (steps IN ('complete','truncated','expired','absent')),
  steps_reason    TEXT,
  payload_json    TEXT NOT NULL CHECK (length(payload_json) <= 16384),
  derived_at      TEXT NOT NULL
);
${V199_PROJECT_NETWORK_DDL};
CREATE TABLE confinement_setting (
  id               INTEGER PRIMARY KEY CHECK (id = 1),
  unfenced_allowed INTEGER NOT NULL DEFAULT 0 CHECK (unfenced_allowed IN (0, 1)),
  updated_at       TEXT,
  updated_by       TEXT
);
CREATE TABLE project_writes (
  repo        TEXT PRIMARY KEY,
  mode        TEXT NOT NULL CHECK (mode IN ('workspace', 'anywhere')),
  updated_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL
);
CREATE TABLE project_check_access (
  repo        TEXT PRIMARY KEY,
  level       TEXT NOT NULL CHECK (level IN ('sandboxed', 'sign-ins', 'unsandboxed')),
  updated_at  TEXT NOT NULL,
  updated_by  TEXT NOT NULL
);
CREATE TABLE project_sandbox (
  repo              TEXT PRIMARY KEY,
  read_deny_json    TEXT NOT NULL DEFAULT '[]',
  mach_lookup_json  TEXT NOT NULL DEFAULT '[]',
  updated_at        TEXT NOT NULL,
  updated_by        TEXT NOT NULL
);
CREATE TABLE flow_script_provenance (
  repo TEXT NOT NULL, name TEXT NOT NULL, snapshot TEXT, PRIMARY KEY (repo, name)
);
CREATE TABLE flow_unattended_grant (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  flow            INTEGER NOT NULL,
  repo            TEXT NOT NULL,
  flow_revision   INTEGER NOT NULL,
  terms_json      TEXT NOT NULL,
  digest          TEXT NOT NULL,
  signed_by       TEXT NOT NULL,
  signed_at       TEXT NOT NULL,
  absolute_expiry TEXT NOT NULL,
  revoked_at      TEXT,
  revoked_by      TEXT,
  revoke_reason   TEXT
);
CREATE UNIQUE INDEX flow_unattended_live ON flow_unattended_grant (flow) WHERE revoked_at IS NULL;
CREATE INDEX flow_unattended_digest ON flow_unattended_grant (digest);
CREATE TABLE flow_unattended_run (
  grant_id INTEGER NOT NULL,
  day      TEXT NOT NULL,
  task_id  TEXT NOT NULL,
  at       TEXT NOT NULL,
  PRIMARY KEY (grant_id, task_id)
);
CREATE INDEX flow_unattended_run_day ON flow_unattended_run (grant_id, day);
CREATE TABLE run_pause (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run           INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_ref      INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  request_id    TEXT NOT NULL UNIQUE,
  requested_by  TEXT NOT NULL,
  requested_via TEXT NOT NULL CHECK (requested_via IN ('cli','web','chat','phone')),
  requested_at  TEXT NOT NULL,
  note          INTEGER REFERENCES task_steer(id) ON DELETE SET NULL,
  sent_at       TEXT,
  paused_at     TEXT,
  resumed_at    TEXT,
  ended_at      TEXT
);
CREATE INDEX run_pause_by_run ON run_pause (run, id);
CREATE TABLE run_resume (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  run           INTEGER NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  task_ref      INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  request_id    TEXT NOT NULL UNIQUE,
  requested_by  TEXT NOT NULL,
  requested_via TEXT NOT NULL CHECK (requested_via IN ('cli','web','chat','phone')),
  requested_at  TEXT NOT NULL,
  sent_at       TEXT,
  ended_at      TEXT
);
CREATE INDEX run_resume_by_run ON run_resume (run, id);
CREATE TRIGGER ledger_run_started AFTER INSERT ON run BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.started_at,NEW.runner,(SELECT repo FROM task_ref WHERE id = NEW.task_ref),(SELECT external_id FROM task_ref WHERE id = NEW.task_ref),NEW.id,'run started',NEW.role,'work');
END;
CREATE TRIGGER ledger_run_finished AFTER UPDATE OF outcome ON run
WHEN NEW.outcome IS NOT NULL AND OLD.outcome IS NOT NEW.outcome BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (COALESCE(NEW.finished_at, NEW.started_at),NEW.runner,(SELECT repo FROM task_ref WHERE id = NEW.task_ref),(SELECT external_id FROM task_ref WHERE id = NEW.task_ref),NEW.id,'run finished',NEW.outcome,'work');
END;
CREATE TRIGGER ledger_scope_approved AFTER UPDATE OF approved_at, approved_digest ON task_scope
WHEN NEW.approved_at IS NOT NULL AND (OLD.approved_at IS NOT NEW.approved_at OR OLD.approved_digest IS NOT NEW.approved_digest) BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.approved_at,COALESCE(NEW.approved_by,'system'),(SELECT repo FROM task_ref WHERE backend = 'built-in' AND external_id = NEW.task_id),NEW.task_id,NULL,'scope approved','approved','work');
END;
CREATE TRIGGER ledger_task_state AFTER UPDATE OF state ON task
WHEN OLD.state IS NOT NEW.state BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.updated_at,'system',(SELECT repo FROM task_ref WHERE backend = 'built-in' AND external_id = NEW.id),NEW.id,NULL,'task state changed',NEW.state,'work');
END;
CREATE TRIGGER ledger_task_placed AFTER UPDATE OF repo ON task_ref
WHEN OLD.repo IS NOT NEW.repo BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'),'system',NEW.repo,NEW.external_id,NULL,'task placed','recorded','work');
END;
CREATE TRIGGER ledger_task_registered AFTER INSERT ON task_ref BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ','now'),'system',NEW.repo,NEW.external_id,NULL,'task registered','recorded','work');
END;
CREATE TRIGGER ledger_steer AFTER INSERT ON task_steer BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.created_at,NEW.author,(SELECT repo FROM task_ref WHERE id = NEW.task_ref),(SELECT external_id FROM task_ref WHERE id = NEW.task_ref),NEW.attached_run,'steering added',NEW.authorship_state,'work');
END;
CREATE INDEX work_completion ON action_ledger (task_id, action, source, run_id, id DESC);
CREATE INDEX work_task_ledger ON action_ledger (task_id, id DESC);
CREATE TABLE "notification" (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key       TEXT NOT NULL UNIQUE,
  kind             TEXT NOT NULL,
  subject          TEXT NOT NULL,
  body             TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  -- The push surface (arc 3, v23): a CLOSED attention class and a
  -- machine-minted console link, stamped by producers at enqueue.
  push_class       TEXT CHECK (push_class IN ('decision','pick','merge','attention')),
  link             TEXT,
  resolved_at      TEXT,
  provenance_scope TEXT NOT NULL DEFAULT 'unknown' CHECK (provenance_scope IN ('unknown','installation','project','task')),
  project          TEXT,
  task_ref         INTEGER REFERENCES task_ref(id),
  task_id          TEXT,
  source_run       INTEGER REFERENCES run(id),
  recipient        TEXT
);
CREATE TABLE credential (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL CHECK (${V219_CREDENTIAL_KIND_CHECK}),
  public_id     TEXT NOT NULL,
  account       TEXT NOT NULL,
  name          TEXT NOT NULL,
  secret_hash   TEXT NOT NULL,
  access        TEXT NOT NULL CHECK (access IN ('read','act')),
  projects_json TEXT,
  per_hour      INTEGER,
  purpose       TEXT NOT NULL DEFAULT 'api' CHECK (purpose IN ('api','mcp')),
  generation    INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  created_at    TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  expires_at    TEXT,
  last_used_at  TEXT,
  revoked_at    TEXT,
  revoked_by    TEXT,
  replaces      TEXT,
  replaced_by   TEXT,
  overlap_until TEXT,
  UNIQUE (kind, public_id)
);
CREATE INDEX credential_account ON credential (account, kind);
CREATE INDEX credential_coordinator_secret ON credential (secret_hash) WHERE kind = 'coordinator';
CREATE UNIQUE INDEX coordinator_live_name ON credential (name) WHERE kind = 'coordinator' AND revoked_at IS NULL;
CREATE TRIGGER ledger_coordinator_minted AFTER INSERT ON credential WHEN NEW.kind = 'coordinator' BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source,detail) VALUES (NEW.created_at, NEW.created_by, NULL, NULL, NULL,
    'coordinator minted: ' || NEW.name, 'minted', 'access', 'projects: ' || NEW.projects_json);
END;
CREATE TABLE release_authority (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  generation      INTEGER NOT NULL,
  previous        INTEGER REFERENCES release_authority(id),
  version         TEXT NOT NULL,
  pr              INTEGER NOT NULL,
  branch          TEXT NOT NULL,
  base            TEXT NOT NULL,
  anchor_task     TEXT NOT NULL,
  anchor_digest   TEXT NOT NULL,
  approved_sha    TEXT NOT NULL,
  approved_tree   TEXT NOT NULL,
  artifact_digest TEXT,
  tip_sha         TEXT NOT NULL,
  tip_task        TEXT NOT NULL,
  policy_json     TEXT NOT NULL,
  policy_digest   TEXT NOT NULL,
  verify_command  INTEGER NOT NULL,
  verify_digest   TEXT NOT NULL,
  access_digest   TEXT NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('open','deploying','merge-reserved','merged','revoked','expired','superseded')),
  rev             INTEGER NOT NULL DEFAULT 0,
  lease_owner     TEXT,
  lease_epoch     INTEGER NOT NULL DEFAULT 0,
  lease_expires   TEXT,
  expires_at      TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  ended_at        TEXT,
  ended_by        TEXT,
  UNIQUE (repo, version, pr, generation)
);
CREATE UNIQUE INDEX release_authority_live ON release_authority (repo, version, pr)
  WHERE state IN ('open','deploying','merge-reserved');
CREATE INDEX release_authority_anchor ON release_authority (anchor_task);
CREATE TABLE release_carry (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  authority       INTEGER NOT NULL REFERENCES release_authority(id),
  task_id         TEXT NOT NULL UNIQUE,
  scope_digest    TEXT NOT NULL,
  request_id      TEXT NOT NULL,
  from_sha        TEXT NOT NULL,
  to_sha          TEXT NOT NULL,
  to_tree         TEXT NOT NULL,
  artifact_digest TEXT NOT NULL,
  commits_json    TEXT NOT NULL,
  changed_lines   INTEGER NOT NULL,
  files           INTEGER NOT NULL,
  churn           INTEGER NOT NULL,
  runtime         TEXT NOT NULL,
  proved_at       TEXT NOT NULL,
  UNIQUE (authority, to_sha)
);
CREATE TABLE release_operation (
  id              TEXT PRIMARY KEY,
  authority       INTEGER NOT NULL REFERENCES release_authority(id),
  kind            TEXT NOT NULL CHECK (kind IN ('deploy','merge')),
  task_id         TEXT NOT NULL,
  candidate       TEXT NOT NULL,
  epoch           INTEGER NOT NULL,
  state           TEXT NOT NULL CHECK (state IN ('reserved','running','succeeded','failed','unknown')),
  external_ref    TEXT,
  -- The sha256 of a secret only the reserving coordinator holds: a deploy run adopting this operation proves it.
  secret_hash     TEXT,
  -- 1: reserved by a person's own deploy run with no coordinator holding the release (its epoch is the one it found).
  direct          INTEGER NOT NULL DEFAULT 0,
  -- The process that reserved, then issued, the call: its pid, its start time and when it was recorded (real time).
  -- Recovery settles a started operation only once that process is proven gone (review round 2).
  issuer_pid      INTEGER,
  issuer_started  TEXT,
  issued_at       TEXT,
  -- A person's direct deploy: the staging folder its deployment journals in.
  stage           TEXT,
  reserved_at     TEXT NOT NULL,
  finished_at     TEXT,
  detail          TEXT
);
CREATE INDEX release_operation_open ON release_operation (authority, state);
CREATE TABLE release_check_attempt (
  run              INTEGER PRIMARY KEY REFERENCES run(id),
  authority        INTEGER REFERENCES release_authority(id),
  mode             TEXT NOT NULL CHECK (mode IN ('full','targeted')),
  base_run         INTEGER REFERENCES run(id),
  plan_digest      TEXT,
  snapshot_digest  TEXT,
  inventory_digest TEXT NOT NULL,
  context_digest   TEXT NOT NULL,
  nonce_hash       TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  settled_at       TEXT
);
CREATE TABLE main_check_failure (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  sha             TEXT NOT NULL,
  run             INTEGER NOT NULL,
  item            TEXT NOT NULL,
  opened_at       TEXT NOT NULL,
  cleared_by_run  INTEGER,
  cleared_at      TEXT,
  UNIQUE (repo, run, item)
);
CREATE INDEX main_check_failure_open ON main_check_failure (repo) WHERE cleared_at IS NULL;
CREATE TABLE nightly_check (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  repo            TEXT NOT NULL,
  sha             TEXT NOT NULL,
  task            TEXT,
  run             INTEGER,
  outcome         TEXT,
  at              TEXT NOT NULL
);
CREATE TABLE run_live_detail (
  run         INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  commands    INTEGER NOT NULL CHECK (commands IN (0,1)),
  captured_at TEXT NOT NULL
);
CREATE INDEX run_live_open ON run (id) WHERE outcome IS NULL AND id > 0;
CREATE INDEX run_live_recent ON run (finished_at) WHERE outcome IS NOT NULL AND id > 0;
CREATE TABLE service_lifecycle (
  component   TEXT PRIMARY KEY,
  state       TEXT NOT NULL CHECK (state IN ('started','draining','stopped')),
  holder      TEXT NOT NULL,
  pid         INTEGER,
  changed_at  TEXT NOT NULL,
  beat_at     TEXT NOT NULL,
  drain_until TEXT
);
CREATE TABLE latency_timeline (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  kind            TEXT NOT NULL CHECK (kind IN ('console','release-check','deploy')),
  subject         TEXT NOT NULL,
  task_id         TEXT,
  run_id          INTEGER,
  started_at      TEXT NOT NULL,
  total_ms        INTEGER NOT NULL,
  milestones_json TEXT NOT NULL
);
CREATE INDEX latency_timeline_by_kind ON latency_timeline (kind, id);
CREATE INDEX latency_timeline_by_run ON latency_timeline (run_id) WHERE run_id IS NOT NULL;
CREATE INDEX latency_timeline_by_task ON latency_timeline (task_id) WHERE task_id IS NOT NULL;
CREATE TABLE live_backup (
  id            INTEGER PRIMARY KEY CHECK (id = 1),
  enabled       INTEGER NOT NULL DEFAULT 1,
  every_minutes INTEGER NOT NULL DEFAULT 5,
  keep          INTEGER NOT NULL DEFAULT 24,
  folder        TEXT,
  holder        TEXT,
  held_until    TEXT,
  latest_file   TEXT,
  latest_sha256 TEXT,
  latest_at     TEXT,
  latest_schema INTEGER,
  latest_bytes  INTEGER,
  tried_at      TEXT,
  problem       TEXT
);
CREATE TABLE nightly_lane (
  repo          TEXT NOT NULL,
  lane_id       TEXT NOT NULL,
  workflow      TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  seeded_at     TEXT NOT NULL,
  retired_at    TEXT,
  retired_by    TEXT,
  retired_proof TEXT,
  PRIMARY KEY (repo, lane_id)
);
CREATE TABLE nightly_lane_alias (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  repo    TEXT NOT NULL,
  lane_id TEXT NOT NULL,
  name    TEXT NOT NULL,
  by      TEXT NOT NULL,
  proof   TEXT NOT NULL,
  at      TEXT NOT NULL
);
CREATE INDEX nightly_lane_alias_by_name ON nightly_lane_alias (repo, name, id);
CREATE TABLE github_nightly_cursor (
  repo          TEXT PRIMARY KEY,
  page_cursor   TEXT NOT NULL,
  last_ok_at    TEXT,
  last_why      TEXT,
  last_tried_at TEXT
);
CREATE TABLE github_nightly_watch (
  repo            TEXT NOT NULL,
  gh_run          INTEGER NOT NULL,
  created_at      TEXT NOT NULL,
  attempts_read   INTEGER NOT NULL DEFAULT 0 CHECK (attempts_read >= 0),
  finished        INTEGER NOT NULL DEFAULT 0 CHECK (finished IN (0, 1)),
  last_checked_at TEXT,
  PRIMARY KEY (repo, gh_run)
);
CREATE TABLE nightly_lane_job (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  repo         TEXT NOT NULL,
  lane_id      TEXT NOT NULL,
  gh_run       INTEGER NOT NULL,
  run_created_at TEXT NOT NULL,
  attempt      INTEGER NOT NULL,
  job_id       INTEGER NOT NULL,
  sha          TEXT NOT NULL,
  started_at   TEXT,
  completed_at TEXT,
  conclusion   TEXT,
  cause        TEXT NOT NULL CHECK (cause IN ('passed','test-failure','runner-failure','not-run')),
  read_at      TEXT NOT NULL,
  UNIQUE (repo, gh_run, attempt, job_id)
);
CREATE INDEX nightly_lane_job_passes ON nightly_lane_job (repo, lane_id, started_at) WHERE cause = 'passed';
CREATE TABLE nightly_lane_failure (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  repo           TEXT NOT NULL,
  lane_id        TEXT NOT NULL,
  gh_run         INTEGER NOT NULL,
  run_created_at TEXT NOT NULL,
  attempt        INTEGER NOT NULL,
  job_id         INTEGER NOT NULL,
  sha            TEXT NOT NULL,
  completed_at   TEXT NOT NULL,
  opened_at      TEXT NOT NULL,
  cleared_at     TEXT,
  cleared_by_job TEXT,
  closed_why     TEXT,
  UNIQUE (repo, gh_run, attempt, job_id)
);
CREATE INDEX nightly_lane_failure_open ON nightly_lane_failure (repo, id) WHERE cleared_at IS NULL;
CREATE TABLE nightly_exemption (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  task         TEXT NOT NULL,
  candidate    TEXT NOT NULL,
  failure_id   INTEGER NOT NULL REFERENCES nightly_lane_failure(id),
  pr           INTEGER NOT NULL,
  gh_run       INTEGER NOT NULL,
  attempt      INTEGER NOT NULL,
  job_id       INTEGER NOT NULL,
  started_at   TEXT NOT NULL,
  completed_at TEXT NOT NULL,
  read_at      TEXT NOT NULL,
  UNIQUE (task, candidate, failure_id)
);
CREATE TABLE eval_campaign (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL DEFAULT 'eval' CHECK (kind IN ('eval','reviewer')),
  canonical         INTEGER NOT NULL CHECK (canonical IN (0, 1)),
  manifest_digest   TEXT NOT NULL,
  build_digest      TEXT NOT NULL,
  version           TEXT NOT NULL,
  baseline_campaign TEXT,
  k                 INTEGER NOT NULL CHECK (k >= 1),
  sealed_json       TEXT NOT NULL,
  started_by        TEXT NOT NULL,
  started_proof     TEXT NOT NULL,
  runner_host       TEXT NOT NULL,
  runner_pid        INTEGER NOT NULL,
  runner_started    TEXT,
  admitted_at       TEXT NOT NULL,
  finished_at       TEXT,
  state             TEXT NOT NULL CHECK (state IN ('running','complete','incomplete')),
  why               TEXT,
  spending_unknown  INTEGER NOT NULL DEFAULT 0 CHECK (spending_unknown IN (0, 1)),
  settled_at        TEXT
);
CREATE UNIQUE INDEX eval_campaign_one_canonical ON eval_campaign (canonical) WHERE state = 'running' AND canonical = 1;
CREATE TABLE eval_attempt (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign              TEXT NOT NULL REFERENCES eval_campaign(id),
  case_id               TEXT NOT NULL,
  case_version          TEXT NOT NULL,
  n                     INTEGER NOT NULL CHECK (n >= 1),
  replaces              INTEGER NOT NULL DEFAULT 0,
  outcome               TEXT CHECK (outcome IN ('pass','fail','error','unevaluated')),
  error_why             TEXT,
  model_pinned          TEXT NOT NULL,
  model_reported        TEXT,
  dispatches            INTEGER,
  api_microusd          INTEGER,
  subscription_microusd INTEGER,
  usage_unknown         INTEGER NOT NULL DEFAULT 0 CHECK (usage_unknown IN (0, 1)),
  turns                 INTEGER,
  tokens_in             INTEGER,
  cache_read            INTEGER,
  cache_write           INTEGER,
  tokens_out            INTEGER,
  tool_calls            INTEGER,
  wall_ms               INTEGER,
  world_dir             TEXT,
  world_pgid            INTEGER,
  world_processes_json  TEXT,
  started_at            TEXT NOT NULL,
  finished_at           TEXT,
  UNIQUE (campaign, case_id, n, replaces)
);
CREATE TABLE eval_invocation (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt               INTEGER NOT NULL REFERENCES eval_attempt(id),
  kind                  TEXT NOT NULL,
  world_ref             TEXT NOT NULL,
  recorded              INTEGER NOT NULL CHECK (recorded IN (0, 1)),
  amount                TEXT NOT NULL CHECK (amount IN ('api','subscription','unknown')),
  api_microusd          INTEGER CHECK (api_microusd IS NULL OR api_microusd >= 0),
  subscription_microusd INTEGER CHECK (subscription_microusd IS NULL OR subscription_microusd >= 0),
  model_reported        TEXT,
  UNIQUE (attempt, world_ref)
);
CREATE TABLE youiyoux_intake (
  repo        TEXT PRIMARY KEY,
  enabled     INTEGER CHECK (enabled IS NULL OR enabled IN (0, 1)),
  uses        INTEGER NOT NULL DEFAULT 0 CHECK (uses IN (0, 1)),
  changed_by  TEXT,
  changed_at  TEXT,
  checked_at  TEXT,
  invalid     INTEGER NOT NULL DEFAULT 0 CHECK (invalid >= 0),
  problem     TEXT
);
CREATE TABLE youiyoux_request (
  repo          TEXT NOT NULL,
  request       TEXT NOT NULL CHECK (length(request) = 12 AND request GLOB 'r-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  task_id       TEXT,
  note          TEXT,
  filed_at      TEXT NOT NULL,
  status        TEXT CHECK (status IS NULL OR status IN ('queued','needs-you','building','ready','done','failed','stopped')),
  detail        TEXT,
  status_at     TEXT,
  written_at    TEXT,
  written_base  TEXT,
  write_problem TEXT,
  route         TEXT,
  component     TEXT,
  source_at     TEXT,
  kind          TEXT NOT NULL DEFAULT 'change' CHECK (kind IN ('change','options')),
  proposal      TEXT CHECK (proposal IS NULL OR (length(proposal) = 12 AND proposal GLOB 'p-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')),
  proposal_state TEXT CHECK (proposal_state IS NULL OR proposal_state IN ('copied','taken','missing','unsafe','retry')),
  proposal_digest TEXT CHECK (proposal_digest IS NULL OR (length(proposal_digest) = 64 AND proposal_digest NOT GLOB '*[^0-9a-f]*')),
  proposal_run  INTEGER,
  proposal_note TEXT,
  proposal_at   TEXT,
  decided       TEXT CHECK (decided IS NULL OR decided IN ('chosen','dismissed')),
  decided_at    TEXT,
  decided_note  TEXT,
  PRIMARY KEY (repo, request),
  UNIQUE (task_id),
  CHECK ((kind = 'options') = (proposal IS NOT NULL)),
  CHECK (proposal_state IS NULL OR kind = 'options'),
  CHECK (decided IS NULL OR coalesce(proposal_state = 'copied' AND proposal_digest IS NOT NULL, 0))
);
CREATE TABLE flow_browser_grant (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  flow          INTEGER NOT NULL,
  repo          TEXT NOT NULL,
  flow_revision INTEGER NOT NULL,
  flow_digest   TEXT NOT NULL,
  digest        TEXT NOT NULL,
  zones_json    TEXT NOT NULL,
  signed_by     TEXT NOT NULL,
  signed_at     TEXT NOT NULL,
  proof         TEXT NOT NULL,
  revoked_at    TEXT,
  revoked_by    TEXT
);
CREATE UNIQUE INDEX flow_browser_live ON flow_browser_grant (flow) WHERE revoked_at IS NULL;
${V220_TASK_ARCHIVE_DDL};
CREATE TABLE branch_check_run (
  repo           TEXT NOT NULL,
  run_id         INTEGER NOT NULL,
  branch         TEXT NOT NULL,
  workflow       TEXT NOT NULL,
  head_sha       TEXT NOT NULL,
  conclusion     TEXT NOT NULL CHECK (conclusion IN ('success','failure')),
  run_created_at TEXT NOT NULL,
  observed_at    TEXT NOT NULL,
  PRIMARY KEY (repo, run_id)
);
CREATE INDEX branch_check_run_by_workflow ON branch_check_run (repo, branch, workflow, run_created_at);
CREATE TABLE merge_in_flight (
  publication INTEGER PRIMARY KEY REFERENCES publication(id),
  task_ref    INTEGER NOT NULL REFERENCES task_ref(id),
  token       TEXT NOT NULL,
  by          TEXT NOT NULL,
  at          TEXT NOT NULL
);
CREATE TABLE deploy_in_flight (
  task_ref INTEGER PRIMARY KEY REFERENCES task_ref(id),
  run      INTEGER NOT NULL,
  at       TEXT NOT NULL
);
CREATE TABLE flow_step_task (
  card    INTEGER NOT NULL,
  entry   INTEGER NOT NULL,
  task_id TEXT NOT NULL,
  PRIMARY KEY (card, entry, task_id)
);
CREATE TABLE ci_check (
  github_repo  TEXT NOT NULL,
  pr_number    INTEGER NOT NULL,
  head_sha     TEXT NOT NULL,
  -- A check's identity: its kind (check run or commit status), its workflow and its name, so two workflows' checks
  -- with the same name stay two rows (a failing one never hides behind a passing namesake).
  ident        TEXT NOT NULL,
  name         TEXT NOT NULL,
  workflow     TEXT,
  state        TEXT NOT NULL CHECK (state IN ('queued','running','passed','failed','skipped','cancelled','neutral')),
  started_at   TEXT,
  completed_at TEXT,
  url          TEXT,
  observed_at  TEXT NOT NULL,
  PRIMARY KEY (github_repo, pr_number, head_sha, ident)
);
CREATE TABLE release_step (
  task_id    TEXT NOT NULL,
  tag        TEXT NOT NULL,
  version    TEXT NOT NULL,
  pr         INTEGER,
  step       TEXT NOT NULL,
  state      TEXT NOT NULL CHECK (state IN ('running','done','failed','waiting')),
  started_at TEXT NOT NULL,
  ended_at   TEXT,
  detail     TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (task_id, tag, step)
);
CREATE INDEX release_step_by_task ON release_step (task_id, updated_at);
CREATE TABLE local_mode (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  owner          TEXT NOT NULL REFERENCES approver(name),
  generation     INTEGER NOT NULL CHECK (generation >= 1),
  enabled        INTEGER NOT NULL CHECK (enabled IN (0,1)),
  initialized_at TEXT NOT NULL,
  changed_at     TEXT NOT NULL
);
CREATE TABLE run_cohort (
  run              INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  task_ref         INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  root_ref         INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  repo             TEXT,
  role             TEXT NOT NULL CHECK (role IN ('builder','repair')),
  size             TEXT CHECK (size IS NULL OR size IN ('small','medium','large')),
  risky            INTEGER CHECK (risky IS NULL OR risky IN (0,1)),
  quality_mode     TEXT NOT NULL CHECK (quality_mode IN ('default','strict')),
  evidence_demands INTEGER NOT NULL CHECK (evidence_demands IN (0,1)),
  publication      TEXT NOT NULL CHECK (publication IN ('none','notify','automerge')),
  release          INTEGER NOT NULL CHECK (release IN (0,1)),
  protected        INTEGER NOT NULL CHECK (protected IN (0,1)),
  selection_json   TEXT NOT NULL,
  route_digest     TEXT NOT NULL,
  provider         TEXT NOT NULL,
  model            TEXT,
  cohort_size      TEXT CHECK (cohort_size IS NULL OR cohort_size IN ('small','medium')),
  ineligible       TEXT,
  started_at       TEXT NOT NULL,
  CHECK ((cohort_size IS NULL) = (ineligible IS NOT NULL))
);
CREATE INDEX run_cohort_by_task ON run_cohort (task_ref);
CREATE INDEX run_cohort_by_root ON run_cohort (repo, root_ref);
CREATE TABLE route_record (
  task_ref            INTEGER PRIMARY KEY REFERENCES task_ref(id) ON DELETE CASCADE,
  repo                TEXT,
  cohort_size         TEXT CHECK (cohort_size IS NULL OR cohort_size IN ('small','medium')),
  provider            TEXT,
  model               TEXT,
  state               TEXT NOT NULL CHECK (state IN ('pending','provisional','mature','rejected','not-counted')),
  reason              TEXT,
  result_run          INTEGER REFERENCES run(id) ON DELETE SET NULL,
  first_started_at    TEXT,
  accepted_at         TEXT,
  decided_at          TEXT,
  model_failures      INTEGER NOT NULL DEFAULT 0 CHECK (model_failures >= 0),
  infra_failures      INTEGER NOT NULL DEFAULT 0 CHECK (infra_failures >= 0),
  api_microusd        INTEGER NOT NULL DEFAULT 0 CHECK (api_microusd >= 0),
  subscription_runs   INTEGER NOT NULL DEFAULT 0 CHECK (subscription_runs >= 0),
  subscription_tokens INTEGER NOT NULL DEFAULT 0 CHECK (subscription_tokens >= 0),
  unknown_runs        INTEGER NOT NULL DEFAULT 0 CHECK (unknown_runs >= 0),
  remediation_runs    INTEGER NOT NULL DEFAULT 0 CHECK (remediation_runs >= 0),
  person_revisions    INTEGER NOT NULL DEFAULT 0 CHECK (person_revisions >= 0),
  first_check_passed  INTEGER CHECK (first_check_passed IS NULL OR first_check_passed IN (0,1)),
  agent_turns         INTEGER NOT NULL DEFAULT 0 CHECK (agent_turns >= 0),
  turns_unknown_runs  INTEGER NOT NULL DEFAULT 0 CHECK (turns_unknown_runs >= 0),
  provenance_json     TEXT NOT NULL DEFAULT '[]',
  settled             INTEGER NOT NULL DEFAULT 0 CHECK (settled IN (0,1)),
  closed              INTEGER NOT NULL DEFAULT 0 CHECK (closed IN (0,1)),
  evaluated_at        TEXT NOT NULL,
  CHECK ((state IN ('rejected','not-counted')) = (reason IS NOT NULL)),
  CHECK (closed = 0 OR settled = 1)
);
CREATE INDEX route_record_by_cohort ON route_record (repo, cohort_size, state, first_started_at);
CREATE INDEX route_record_open ON route_record (evaluated_at) WHERE closed = 0;
CREATE TABLE route_rule (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  repo                TEXT NOT NULL,
  cohort_size         TEXT NOT NULL CHECK (cohort_size IN ('small','medium')),
  kind                TEXT NOT NULL CHECK (kind IN ('rule','trial')),
  provider            TEXT NOT NULL,
  model               TEXT NOT NULL,
  configured_provider TEXT NOT NULL,
  configured_model    TEXT,
  state               TEXT NOT NULL CHECK (state IN ('active','trialling','paused','switched-off','turned-off','expired','dropped','finished')),
  generation          INTEGER NOT NULL DEFAULT 1 CHECK (generation >= 1),
  grant_json          TEXT NOT NULL,
  prices_json         TEXT NOT NULL,
  depends_json        TEXT NOT NULL,
  trial_limit         INTEGER CHECK (trial_limit IS NULL OR trial_limit >= 1),
  accepted_by         TEXT NOT NULL,
  accepted_at         TEXT NOT NULL,
  ended_at            TEXT,
  ended_by            TEXT,
  end_reason          TEXT,
  CHECK ((kind = 'trial') = (trial_limit IS NOT NULL))
);
CREATE UNIQUE INDEX route_rule_one_winner ON route_rule (repo, cohort_size) WHERE state IN ('active','trialling','paused');
CREATE TABLE route_exposure (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  rule       INTEGER NOT NULL REFERENCES route_rule(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  closed_at  TEXT,
  UNIQUE (task_ref, rule)
);
CREATE TABLE route_exposure_event (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  exposure INTEGER NOT NULL REFERENCES route_exposure(id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('proposed','refiled','approved-as-proposed','approved-with-other','cancelled')),
  model    TEXT,
  at       TEXT NOT NULL,
  CHECK ((kind = 'approved-with-other') = (model IS NOT NULL))
);
CREATE INDEX route_exposure_event_by_exposure ON route_exposure_event (exposure, id);
CREATE TABLE route_trial_reservation (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  rule         INTEGER NOT NULL REFERENCES route_rule(id) ON DELETE CASCADE,
  task_ref     INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  scope_digest TEXT NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('reserved','consumed','released')),
  consumed_run INTEGER REFERENCES run(id) ON DELETE SET NULL,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE (rule, task_ref),
  CHECK (state = 'consumed' OR consumed_run IS NULL)
);
CREATE TABLE models_generation (
  scope      TEXT NOT NULL,
  phase      TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  changed_at TEXT NOT NULL,
  PRIMARY KEY (scope, phase)
);
CREATE TABLE check_fact (
  run               INTEGER PRIMARY KEY REFERENCES run(id),
  repo              TEXT,
  task_ref          INTEGER NOT NULL,
  head              TEXT,
  tree              TEXT,
  command_digest    TEXT,
  access            TEXT,
  harness_digest    TEXT,
  lockfile          TEXT,
  conditions_digest TEXT,
  conditions_class  TEXT,
  purpose           TEXT NOT NULL CHECK (purpose IN ('ordinary','release','nightly')),
  learn_state       TEXT NOT NULL CHECK (learn_state IN ('recorded','not-recorded','not-asked')),
  learn_why         TEXT,
  recorded_at       TEXT NOT NULL,
  CHECK ((learn_state = 'not-recorded') = (learn_why IS NOT NULL)),
  CHECK ((conditions_digest IS NULL) = (conditions_class IS NULL)),
  CHECK (conditions_digest IS NULL OR tree IS NOT NULL)
);
CREATE INDEX check_fact_by_repo ON check_fact (repo, recorded_at);
CREATE INDEX check_fact_by_tree ON check_fact (tree, conditions_digest);
CREATE TABLE check_result (
  run         INTEGER NOT NULL REFERENCES check_fact(run),
  identity    TEXT NOT NULL CHECK (length(identity) BETWEEN 1 AND 2600),
  state       TEXT NOT NULL CHECK (state IN ('failed','passed','skipped','passed-on-retry')),
  source      TEXT NOT NULL CHECK (source IN ('receipt','report','log','learn')),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (run, identity, source)
);
CREATE INDEX check_result_by_identity ON check_result (identity, run);
CREATE TABLE local_observation (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  repo              TEXT NOT NULL,
  identity          TEXT NOT NULL,
  failed_run        INTEGER NOT NULL REFERENCES run(id),
  passed_run        INTEGER NOT NULL REFERENCES run(id),
  tree              TEXT NOT NULL,
  conditions_digest TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('regate','same-tree','in-check-retry')),
  observed_at       TEXT NOT NULL,
  UNIQUE (identity, failed_run, passed_run),
  CHECK ((kind = 'in-check-retry') = (failed_run = passed_run))
);
CREATE INDEX local_observation_by_repo ON local_observation (repo, identity, observed_at);
CREATE TABLE ci_flaky_observation (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  repo              TEXT NOT NULL,
  provider          TEXT NOT NULL CHECK (provider = 'github'),
  repository        TEXT NOT NULL,
  workflow          TEXT NOT NULL,
  lane_id           TEXT NOT NULL,
  lane_name         TEXT NOT NULL,
  workflow_run_id   INTEGER NOT NULL CHECK (workflow_run_id >= 1),
  head_sha          TEXT NOT NULL,
  failed_attempt    INTEGER NOT NULL CHECK (failed_attempt >= 1),
  failed_job_id     INTEGER NOT NULL,
  failed_conclusion TEXT NOT NULL,
  passed_attempt    INTEGER NOT NULL,
  passed_job_id     INTEGER NOT NULL,
  passed_conclusion TEXT NOT NULL,
  observed_at       TEXT NOT NULL,
  UNIQUE (provider, repository, workflow_run_id, lane_id, failed_attempt, passed_attempt),
  CHECK (passed_attempt > failed_attempt)
);
CREATE INDEX ci_flaky_observation_by_repo ON ci_flaky_observation (repo, lane_id, observed_at);
CREATE TABLE ci_pairing_rejected (
  provider        TEXT NOT NULL CHECK (provider = 'github'),
  repository      TEXT NOT NULL,
  workflow_run_id INTEGER NOT NULL CHECK (workflow_run_id >= 1),
  attempt         INTEGER NOT NULL CHECK (attempt >= 1),
  lane_id         TEXT,
  why             TEXT NOT NULL,
  at              TEXT NOT NULL,
  PRIMARY KEY (provider, repository, workflow_run_id, attempt, why)
);
CREATE TABLE learning_watch (
  repo       TEXT NOT NULL,
  identity   TEXT NOT NULL CHECK (length(identity) BETWEEN 1 AND 2600),
  reason     TEXT NOT NULL CHECK (reason IN ('note','observation')),
  source_ref TEXT NOT NULL,
  since      TEXT NOT NULL,
  until      TEXT,
  PRIMARY KEY (repo, identity, reason, source_ref),
  CHECK (until IS NULL OR until >= since)
);
CREATE INDEX learning_watch_open ON learning_watch (repo, since) WHERE until IS NULL;`,
`CREATE TABLE lesson_note (
  proposal                INTEGER PRIMARY KEY REFERENCES memory_proposal(id),
  repo                    TEXT NOT NULL,
  failed_run              INTEGER NOT NULL REFERENCES run(id),
  passing_run             INTEGER NOT NULL REFERENCES run(id),
  repair_chain            INTEGER REFERENCES repair_chain(id),
  revision_origin         TEXT CHECK (revision_origin IS NULL OR revision_origin IN ('person','automatic-review','flow','lead','machine')),
  identities_json         TEXT NOT NULL,
  changed_paths_json      TEXT NOT NULL,
  test_files_changed_json TEXT NOT NULL,
  facts_digest            TEXT NOT NULL,
  created_at              TEXT NOT NULL,
  CHECK (failed_run <> passing_run)
);
CREATE INDEX lesson_note_by_repo ON lesson_note (repo, created_at);
CREATE TABLE lesson_note_tally (
  note                INTEGER NOT NULL REFERENCES lesson_note(proposal),
  month               TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  executions          INTEGER NOT NULL DEFAULT 0 CHECK (executions >= 0),
  failures            INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0 AND failures <= executions),
  mixed_failures      INTEGER NOT NULL DEFAULT 0 CHECK (mixed_failures >= 0),
  received_executions INTEGER NOT NULL DEFAULT 0 CHECK (received_executions >= 0 AND received_executions <= executions),
  received_failures   INTEGER NOT NULL DEFAULT 0 CHECK (received_failures >= 0 AND received_failures <= received_executions AND received_failures <= failures),
  unreported_checks   INTEGER NOT NULL DEFAULT 0 CHECK (unreported_checks >= 0),
  sources_json        TEXT NOT NULL DEFAULT '[]',
  partial             INTEGER NOT NULL DEFAULT 0 CHECK (partial IN (0,1)),
  PRIMARY KEY (note, month)
);
CREATE TABLE memory_use (
  run         INTEGER NOT NULL REFERENCES run(id),
  repo        TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('lesson','reference','decision')),
  item        TEXT NOT NULL,
  version     INTEGER,
  phase       TEXT NOT NULL,
  included_at TEXT,
  PRIMARY KEY (run, kind, item)
);
CREATE INDEX memory_use_by_item ON memory_use (repo, kind, item, run);
CREATE TABLE memory_tidy_proposal (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  repo          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('retire','merge','contradiction','note-failing','restore','unmerge')),
  items_json    TEXT NOT NULL,
  after_text    TEXT,
  rationale     TEXT NOT NULL,
  evidence_json TEXT NOT NULL,
  source        TEXT NOT NULL CHECK (source IN ('usage','duplicate','model','note','person')),
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected','stale')),
  created_at    TEXT NOT NULL,
  decided_by    TEXT,
  decided_proof TEXT,
  decided_at    TEXT,
  CHECK ((status = 'pending') = (decided_at IS NULL)),
  CHECK (status IN ('accepted','rejected') OR (decided_by IS NULL AND decided_proof IS NULL)),
  CHECK (status NOT IN ('accepted','rejected') OR decided_by IS NOT NULL)
);
CREATE INDEX memory_tidy_proposal_pending ON memory_tidy_proposal (repo, status, kind);
CREATE TABLE decision_merge (
  merge                INTEGER NOT NULL,
  successor            INTEGER NOT NULL REFERENCES project_decision(id),
  successor_revision   INTEGER NOT NULL CHECK (successor_revision >= 1),
  predecessor          INTEGER NOT NULL REFERENCES project_decision(id),
  predecessor_revision INTEGER NOT NULL CHECK (predecessor_revision >= 1),
  at                   TEXT NOT NULL,
  by                   TEXT NOT NULL,
  undone_at            TEXT,
  undone_by            TEXT,
  PRIMARY KEY (merge, predecessor),
  CHECK (successor <> predecessor),
  CHECK ((undone_at IS NULL) = (undone_by IS NULL))
);
CREATE INDEX decision_merge_by_successor ON decision_merge (successor);
CREATE INDEX decision_merge_by_predecessor ON decision_merge (predecessor);
CREATE TRIGGER check_fact_no_update BEFORE UPDATE ON check_fact BEGIN SELECT RAISE(ABORT,'check facts are recorded once'); END;
CREATE TRIGGER check_fact_no_delete BEFORE DELETE ON check_fact BEGIN SELECT RAISE(ABORT,'check facts are kept'); END;
CREATE TRIGGER check_result_no_update BEFORE UPDATE ON check_result BEGIN SELECT RAISE(ABORT,'check results are recorded once'); END;
CREATE TRIGGER local_observation_no_update BEFORE UPDATE ON local_observation BEGIN SELECT RAISE(ABORT,'observations are recorded once'); END;
CREATE TRIGGER ci_flaky_observation_no_update BEFORE UPDATE ON ci_flaky_observation BEGIN SELECT RAISE(ABORT,'observations are recorded once'); END;
CREATE TRIGGER ci_pairing_rejected_no_update BEFORE UPDATE ON ci_pairing_rejected BEGIN SELECT RAISE(ABORT,'rejected pairings are recorded once'); END;
CREATE TRIGGER learning_watch_only_ends BEFORE UPDATE ON learning_watch
  WHEN NEW.repo IS NOT OLD.repo OR NEW.identity IS NOT OLD.identity OR NEW.reason IS NOT OLD.reason OR NEW.source_ref IS NOT OLD.source_ref
    OR NEW.since IS NOT OLD.since OR OLD.until IS NOT NULL OR NEW.until IS NULL
  BEGIN SELECT RAISE(ABORT,'a tracked identity only ends, once'); END;
CREATE TRIGGER learning_watch_no_delete BEFORE DELETE ON learning_watch BEGIN SELECT RAISE(ABORT,'tracked identities are kept'); END;
CREATE TRIGGER lesson_note_no_update BEFORE UPDATE ON lesson_note BEGIN SELECT RAISE(ABORT,'lesson note facts are recorded once'); END;
CREATE TRIGGER lesson_note_no_delete BEFORE DELETE ON lesson_note BEGIN SELECT RAISE(ABORT,'lesson notes are kept'); END;
CREATE TRIGGER lesson_note_tally_only_counts BEFORE UPDATE ON lesson_note_tally
  WHEN NEW.note IS NOT OLD.note OR NEW.month IS NOT OLD.month OR NEW.executions < OLD.executions OR NEW.failures < OLD.failures
    OR NEW.mixed_failures < OLD.mixed_failures OR NEW.received_executions < OLD.received_executions OR NEW.received_failures < OLD.received_failures
    OR NEW.unreported_checks < OLD.unreported_checks OR NEW.partial < OLD.partial
  BEGIN SELECT RAISE(ABORT,'a tally only counts up'); END;
CREATE TRIGGER lesson_note_tally_no_delete BEFORE DELETE ON lesson_note_tally BEGIN SELECT RAISE(ABORT,'tallies are never pruned'); END;
CREATE TRIGGER memory_use_no_update BEFORE UPDATE ON memory_use BEGIN SELECT RAISE(ABORT,'memory use is recorded once'); END;
CREATE TRIGGER memory_use_no_delete BEFORE DELETE ON memory_use BEGIN SELECT RAISE(ABORT,'memory use is kept'); END;
CREATE TRIGGER memory_tidy_proposal_only_decides BEFORE UPDATE ON memory_tidy_proposal
  WHEN NEW.id IS NOT OLD.id OR NEW.repo IS NOT OLD.repo OR NEW.kind IS NOT OLD.kind OR NEW.items_json IS NOT OLD.items_json
    OR NEW.after_text IS NOT OLD.after_text OR NEW.rationale IS NOT OLD.rationale OR NEW.evidence_json IS NOT OLD.evidence_json
    OR NEW.source IS NOT OLD.source OR NEW.created_at IS NOT OLD.created_at OR OLD.status <> 'pending'
  BEGIN SELECT RAISE(ABORT,'a tidy-up proposal is decided once'); END;
CREATE TRIGGER memory_tidy_proposal_no_delete BEFORE DELETE ON memory_tidy_proposal BEGIN SELECT RAISE(ABORT,'tidy-up proposals are kept'); END;
CREATE TRIGGER decision_merge_only_undone BEFORE UPDATE ON decision_merge
  WHEN NEW.merge IS NOT OLD.merge OR NEW.successor IS NOT OLD.successor OR NEW.successor_revision IS NOT OLD.successor_revision
    OR NEW.predecessor IS NOT OLD.predecessor OR NEW.predecessor_revision IS NOT OLD.predecessor_revision OR NEW.at IS NOT OLD.at
    OR NEW.by IS NOT OLD.by OR OLD.undone_at IS NOT NULL
  BEGIN SELECT RAISE(ABORT,'a merge is undone once, never rewritten'); END;
CREATE TRIGGER decision_merge_no_delete BEFORE DELETE ON decision_merge BEGIN SELECT RAISE(ABORT,'merges are kept'); END;
CREATE TABLE machine_host_alias (
  machine_id    TEXT NOT NULL CHECK (length(machine_id) = 32),
  host          TEXT NOT NULL CHECK (host <> ''),
  first_seen_at TEXT NOT NULL,
  PRIMARY KEY (machine_id, host)
);
CREATE TABLE code_map_version (
  id INTEGER PRIMARY KEY, repo TEXT NOT NULL, remote_digest TEXT NOT NULL, remote_record INTEGER NOT NULL, commit_sha TEXT NOT NULL,
  extractor TEXT NOT NULL, built_at TEXT NOT NULL, manifest BLOB NOT NULL, manifest_sha TEXT NOT NULL, graph BLOB NOT NULL, graph_sha TEXT NOT NULL, report TEXT NOT NULL
);
CREATE INDEX code_map_version_repo ON code_map_version (repo, id);
CREATE TABLE code_map_current (repo TEXT PRIMARY KEY, version INTEGER NOT NULL REFERENCES code_map_version(id));
CREATE TABLE code_map_refresh (
  repo TEXT PRIMARY KEY, lease_token INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_until TEXT,
  request_id INTEGER NOT NULL DEFAULT 0, requested_at TEXT, requested_by TEXT,
  failures INTEGER NOT NULL DEFAULT 0, retry_after TEXT, last_error TEXT, last_checked_at TEXT,
  seen_digest TEXT, seen_record INTEGER, seen_commit TEXT, seen_extractor TEXT, seen_state TEXT,
  spawn_pid INTEGER, spawn_pgid INTEGER, spawn_started TEXT, spawn_folder TEXT, enforced TEXT, proxy TEXT
);
CREATE TABLE code_map_family (
  root_task TEXT PRIMARY KEY, repo TEXT NOT NULL, arm TEXT NOT NULL CHECK (arm IN ('map','holdout')), enrolled_at TEXT NOT NULL, observe_until TEXT NOT NULL
);
CREATE INDEX code_map_family_repo ON code_map_family (repo);
CREATE TABLE code_map_snapshot (
  run INTEGER PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('map','off','none','remote-changed','holdout','unavailable')),
  version INTEGER, excerpt TEXT NOT NULL, excerpt_sha TEXT NOT NULL, file_selected INTEGER NOT NULL CHECK (file_selected IN (0,1))
);
CREATE INDEX code_map_snapshot_version ON code_map_snapshot (version);
CREATE TABLE code_map_delivery (
  id INTEGER PRIMARY KEY, run INTEGER NOT NULL, attempt INTEGER NOT NULL, at TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('delivered','not-delivered')),
  reason TEXT CHECK (reason IS NULL OR reason IN ('no-confinement','write-failed','sha-mismatch','version-pruned','not-selected')), path_sha TEXT,
  UNIQUE (run, attempt)
);
CREATE TABLE code_map_meta (id INTEGER PRIMARY KEY CHECK (id = 1), run_watermark INTEGER NOT NULL);
CREATE TRIGGER code_map_version_no_update BEFORE UPDATE ON code_map_version BEGIN SELECT RAISE(ABORT,'a code map version is immutable'); END;
CREATE TRIGGER code_map_version_guarded_delete BEFORE DELETE ON code_map_version
WHEN EXISTS (SELECT 1 FROM code_map_current WHERE version = OLD.id)
  OR EXISTS (SELECT 1 FROM code_map_snapshot s JOIN run r ON r.id = s.run WHERE s.version = OLD.id AND r.outcome IS NULL)
BEGIN SELECT RAISE(ABORT,'a code map version in use stays'); END;
CREATE TRIGGER code_map_family_no_update BEFORE UPDATE ON code_map_family BEGIN SELECT RAISE(ABORT,'a family arm is frozen'); END;
CREATE TRIGGER code_map_family_no_delete BEFORE DELETE ON code_map_family BEGIN SELECT RAISE(ABORT,'a family arm is frozen'); END;
CREATE TRIGGER code_map_snapshot_no_update BEFORE UPDATE ON code_map_snapshot BEGIN SELECT RAISE(ABORT,'a code map snapshot is immutable'); END;
CREATE TRIGGER code_map_snapshot_no_delete BEFORE DELETE ON code_map_snapshot BEGIN SELECT RAISE(ABORT,'a code map snapshot is immutable'); END;
CREATE TRIGGER code_map_delivery_no_update BEFORE UPDATE ON code_map_delivery BEGIN SELECT RAISE(ABORT,'a code map delivery is immutable'); END;
CREATE TRIGGER code_map_delivery_no_delete BEFORE DELETE ON code_map_delivery BEGIN SELECT RAISE(ABORT,'a code map delivery is immutable'); END;
CREATE TRIGGER code_map_meta_no_update BEFORE UPDATE ON code_map_meta BEGIN SELECT RAISE(ABORT,'the watermark is set once'); END;
CREATE TRIGGER code_map_meta_no_delete BEFORE DELETE ON code_map_meta BEGIN SELECT RAISE(ABORT,'the watermark is set once'); END;
CREATE TABLE vanished_charge (
  run        INTEGER PRIMARY KEY REFERENCES run(id),
  task_ref   INTEGER NOT NULL REFERENCES task_ref(id),
  charged_at TEXT NOT NULL,
  settled_at TEXT
);
CREATE INDEX vanished_charge_open ON vanished_charge (task_ref) WHERE settled_at IS NULL;
CREATE TABLE retry_episode (
  task_ref          INTEGER PRIMARY KEY REFERENCES task_ref(id),
  retries           INTEGER NOT NULL DEFAULT 0 CHECK (retries >= 0),
  reserved_microusd INTEGER NOT NULL DEFAULT 0 CHECK (reserved_microusd >= 0),
  stopped           TEXT CHECK (stopped IS NULL OR stopped IN ('no-budget', 'attempts', 'spend')),
  stopped_run       INTEGER,
  started_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE TABLE check_authorization (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref       INTEGER NOT NULL REFERENCES task_ref(id),
  run            INTEGER NOT NULL REFERENCES run(id),
  candidate      TEXT NOT NULL CHECK (length(candidate) = 40),
  command_digest TEXT NOT NULL,
  level          TEXT NOT NULL CHECK (level IN ('quick', 'full')),
  check_access   TEXT NOT NULL,
  scope_digest   TEXT NOT NULL,
  written_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  used_at        TEXT,
  used_request   INTEGER,
  closed_at      TEXT,
  UNIQUE (task_ref, candidate, command_digest)
);
CREATE INDEX check_authorization_open ON check_authorization (expires_at) WHERE used_at IS NULL AND closed_at IS NULL;
CREATE TABLE builder_service (
  id             INTEGER PRIMARY KEY CHECK (id = 1),
  desired        TEXT NOT NULL CHECK (desired IN ('running', 'stopped')),
  build          TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  set_by         TEXT NOT NULL,
  set_at         TEXT NOT NULL
);
CREATE TABLE builder_restart (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL
);
CREATE TABLE fast_preview (
  id          TEXT PRIMARY KEY,
  actor       TEXT NOT NULL,
  via         TEXT NOT NULL,
  task_id     TEXT NOT NULL,
  repo        TEXT NOT NULL,
  title       TEXT NOT NULL,
  permission  TEXT,
  sizing_json TEXT NOT NULL,
  digest      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  consumed_at TEXT
, turn INTEGER);
CREATE TABLE route_change (
  task_ref        INTEGER PRIMARY KEY REFERENCES task_ref(id),
  scope_digest    TEXT NOT NULL,
  to_route_digest TEXT NOT NULL,
  words           TEXT NOT NULL,
  created_at      TEXT NOT NULL
);
CREATE TABLE check_stamp (
  id      INTEGER PRIMARY KEY,
  run_id  INTEGER NOT NULL,
  digest  TEXT NOT NULL,
  stamp   TEXT NOT NULL,
  at      TEXT NOT NULL,
  UNIQUE (run_id, digest)
);
CREATE TABLE finding (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  family_root   TEXT NOT NULL,
  task_id       TEXT NOT NULL,
  repo          TEXT,
  source        TEXT NOT NULL CHECK (source IN ('build-review', 'person', 'lead', 'check-failure')),
  source_key    TEXT UNIQUE,
  source_run    INTEGER,
  severity      TEXT CHECK (severity IS NULL OR severity IN ('HIGH', 'MEDIUM', 'LOW')),
  file          TEXT,
  line          INTEGER,
  summary       TEXT NOT NULL,
  action        TEXT NOT NULL,
  excerpt       TEXT,
  revision      TEXT,
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'accepted', 'rejected', 'with-person', 'closed')),
  rounds        INTEGER NOT NULL DEFAULT 1,
  sent_by       TEXT NOT NULL,
  sent_at       TEXT NOT NULL,
  delivered_run INTEGER,
  delivered_how TEXT CHECK (delivered_how IS NULL OR delivered_how IN ('mailbox', 'brief')),
  delivered_at  TEXT,
  read_at       TEXT,
  closed_by     TEXT,
  closed_note   TEXT,
  closed_at     TEXT
, ${V212_FINDING_COLUMNS.join(", ")});
CREATE INDEX finding_family ON finding (family_root, state);
CREATE TABLE finding_answer (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  finding   INTEGER NOT NULL REFERENCES finding(id) ON DELETE CASCADE,
  round     INTEGER NOT NULL,
  run       INTEGER NOT NULL,
  answer    TEXT NOT NULL CHECK (answer IN ('accepted', 'rejected')),
  detail    TEXT NOT NULL,
  file      TEXT,
  line      INTEGER,
  revision  TEXT,
  state     TEXT NOT NULL DEFAULT 'saved' CHECK (state IN ('saved', 'counted', 'refused')),
  problem   TEXT,
  at        TEXT NOT NULL,
  UNIQUE (finding, round, run)
);
CREATE TABLE check_repair (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  family_root  TEXT NOT NULL,
  owner_task   TEXT NOT NULL,
  repo         TEXT NOT NULL,
  revision     TEXT NOT NULL,
  failure_key  TEXT NOT NULL,
  source_run   INTEGER NOT NULL,
  state        TEXT NOT NULL CHECK (state IN ('waiting', 'repairing', 'rerunning', 'with-person', 'parked', 'fixed', 'closed')),
  why          TEXT NOT NULL,
  repair_task  TEXT,
  attempt      INTEGER,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  UNIQUE (family_root, revision, failure_key)
);
CREATE INDEX check_repair_state ON check_repair (repo, state);
CREATE TABLE evidence_pair (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  family_root    TEXT NOT NULL,
  repo           TEXT,
  before_run     INTEGER NOT NULL,
  before_head    TEXT NOT NULL,
  receipt_digest TEXT NOT NULL,
  command_digest TEXT,
  saved_by       TEXT NOT NULL,
  saved_at       TEXT NOT NULL,
  UNIQUE (family_root, before_run)
);
CREATE TABLE failing_first (
  family_root TEXT PRIMARY KEY,
  repo        TEXT,
  asked_by    TEXT NOT NULL,
  asked_at    TEXT NOT NULL,
  report_run  INTEGER,
  test        TEXT,
  output      TEXT,
  reported_at TEXT
);
CREATE TABLE provider_capture (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  run         INTEGER NOT NULL UNIQUE,
  repo        TEXT,
  provider    TEXT NOT NULL,
  model       TEXT,
  auth_mode   TEXT,
  exit_code   INTEGER,
  code        TEXT,
  text        TEXT NOT NULL,
  hint        INTEGER NOT NULL DEFAULT 0 CHECK (hint IN (0, 1)),
  label       TEXT CHECK (label IS NULL OR label IN ('exhausted', 'not-exhausted')),
  labelled_by TEXT,
  at          TEXT NOT NULL
);
CREATE INDEX provider_capture_provider ON provider_capture (provider, id);
CREATE TABLE fallback_setting (
  repo            TEXT PRIMARY KEY,
  entries_json    TEXT NOT NULL,
  paid_granted_by TEXT,
  paid_granted_at TEXT,
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE TABLE fallback_walk (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_ref      INTEGER NOT NULL,
  scope_digest  TEXT NOT NULL,
  chain_digest  TEXT NOT NULL,
  cursor        INTEGER NOT NULL DEFAULT 0,
  tail_run      INTEGER NOT NULL,
  state         TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','closed')),
  closed_reason TEXT,
  opened_at     TEXT NOT NULL,
  closed_at     TEXT
);
CREATE UNIQUE INDEX fallback_walk_one_open ON fallback_walk (task_ref) WHERE state = 'open';
CREATE TABLE fallback_move (
  walk           INTEGER NOT NULL REFERENCES fallback_walk(id),
  to_index       INTEGER NOT NULL,
  from_run       INTEGER NOT NULL UNIQUE,
  to_run         INTEGER UNIQUE,
  terminal_class TEXT NOT NULL,
  paid           INTEGER NOT NULL DEFAULT 0,
  moved_at       TEXT NOT NULL,
  PRIMARY KEY (walk, to_index)
);
CREATE TABLE chat_live (
 provider TEXT NOT NULL CHECK (provider IN ('slack','discord','teams')), event TEXT NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('creating','uncertain','placed','finalized','abandoned')),
 message TEXT, generation INTEGER NOT NULL DEFAULT 0, problem TEXT, created TEXT NOT NULL, updated TEXT NOT NULL,
 PRIMARY KEY (provider, event),
 FOREIGN KEY (provider, event) REFERENCES chat_event(provider, id)
);
CREATE TABLE chat_ack (
 provider TEXT NOT NULL CHECK (provider IN ('slack','discord','teams')), event TEXT NOT NULL,
 state TEXT NOT NULL CHECK (state IN ('sent','done','skipped')), created TEXT NOT NULL, updated TEXT NOT NULL,
 PRIMARY KEY (provider, event),
 FOREIGN KEY (provider, event) REFERENCES chat_event(provider, id)
);
CREATE INDEX chat_ack_sent ON chat_ack(provider, state);
CREATE TABLE lead_quick_setting (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE chat_typed_start (
  provider     TEXT NOT NULL CHECK (provider IN ('telegram')),
  event        TEXT NOT NULL,
  proposal     INTEGER NOT NULL,
  card_message TEXT NOT NULL,
  stamp        TEXT NOT NULL,
  how          TEXT NOT NULL CHECK (how IN ('reply', 'next')),
  created      TEXT NOT NULL,
  outcome      TEXT CHECK (outcome IS NULL OR outcome IN ('started', 'refused', 'not-counted')),
  task_id      TEXT,
  finished     TEXT,
  PRIMARY KEY (provider, event),
  FOREIGN KEY (provider, event) REFERENCES chat_event(provider, id)
);
CREATE INDEX chat_typed_start_proposal ON chat_typed_start (proposal);
CREATE TABLE view_preference (
  account    TEXT PRIMARY KEY,
  advanced   INTEGER NOT NULL CHECK (advanced IN (0, 1)),
  source     TEXT NOT NULL CHECK (source IN ('upgrade', 'person')),
  updated_at TEXT
);
CREATE TABLE flexible_terms (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  repo              TEXT NOT NULL,
  terms_json        TEXT NOT NULL CHECK (length(terms_json) <= 16384),
  digest            TEXT NOT NULL,
  signed_terms_json TEXT NOT NULL CHECK (length(signed_terms_json) <= 16384),
  signed_digest     TEXT NOT NULL,
  signed_by         TEXT NOT NULL,
  signed_at         TEXT NOT NULL,
  proof             TEXT NOT NULL CHECK (proof IN ('password-now', 'sso-now')),
  changed_by        TEXT NOT NULL,
  changed_at        TEXT NOT NULL,
  derived_from      INTEGER,
  ended_at          TEXT,
  ended_by          TEXT,
  end_reason        TEXT CHECK (end_reason IS NULL OR end_reason IN ('off', 'lowered', 'replaced', 'lapsed')),
  end_detail        TEXT,
  CHECK ((ended_at IS NULL) = (end_reason IS NULL) AND (ended_at IS NULL) = (ended_by IS NULL))
);
CREATE UNIQUE INDEX flexible_terms_live ON flexible_terms (repo) WHERE ended_at IS NULL;
CREATE TRIGGER flexible_terms_written_once BEFORE UPDATE ON flexible_terms
WHEN OLD.ended_at IS NOT NULL OR NEW.repo IS NOT OLD.repo OR NEW.terms_json IS NOT OLD.terms_json OR NEW.digest IS NOT OLD.digest
  OR NEW.signed_terms_json IS NOT OLD.signed_terms_json OR NEW.signed_digest IS NOT OLD.signed_digest OR NEW.signed_by IS NOT OLD.signed_by
  OR NEW.signed_at IS NOT OLD.signed_at OR NEW.proof IS NOT OLD.proof OR NEW.changed_by IS NOT OLD.changed_by
  OR NEW.changed_at IS NOT OLD.changed_at OR NEW.derived_from IS NOT OLD.derived_from OR NEW.id IS NOT OLD.id
BEGIN
  SELECT RAISE(ABORT, 'flexible terms are written once and end once');
END;
CREATE TABLE flexible_thread (
  id          TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  repo        TEXT NOT NULL,
  base_sha    TEXT NOT NULL CHECK (length(base_sha) IN (40, 64) AND base_sha NOT GLOB '*[^0-9a-f]*'),
  keep_ref    TEXT NOT NULL CHECK (keep_ref = 'refs/toolroll/threads/' || id || '/base'),
  folder      TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  state       TEXT NOT NULL CHECK (state IN ('preparing', 'ready', 'removing', 'removed', 'failed')),
  ended_at    TEXT,
  end_detail  TEXT CHECK (end_detail IS NULL OR length(end_detail) <= 2000),
  live_pid    INTEGER CHECK (live_pid IS NULL OR live_pid > 0),
  live_since  TEXT,
  CHECK ((live_pid IS NULL) = (live_since IS NULL)),
  CHECK ((ended_at IS NULL) = (state IN ('preparing', 'ready', 'removing')))
);
CREATE INDEX flexible_thread_repo ON flexible_thread (repo, state);
CREATE TRIGGER flexible_thread_written_once BEFORE UPDATE ON flexible_thread
WHEN NEW.id IS NOT OLD.id OR NEW.repo IS NOT OLD.repo OR NEW.base_sha IS NOT OLD.base_sha OR NEW.keep_ref IS NOT OLD.keep_ref
  OR NEW.folder IS NOT OLD.folder OR NEW.created_by IS NOT OLD.created_by OR NEW.created_at IS NOT OLD.created_at
  OR OLD.state IN ('removed', 'failed')
  OR (OLD.state = 'removing' AND NEW.state NOT IN ('removing', 'removed', 'failed'))
  OR (OLD.state = 'ready' AND NEW.state = 'preparing')
BEGIN
  SELECT RAISE(ABORT, 'a flexible thread''s repository is written once and its state only moves forward');
END;
CREATE TABLE typed_by_person (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  comment   INTEGER UNIQUE REFERENCES diff_comment(id) ON DELETE CASCADE,
  steer     INTEGER UNIQUE REFERENCES task_steer(id) ON DELETE CASCADE,
  author    TEXT NOT NULL CHECK (length(author) BETWEEN 1 AND 200),
  words     TEXT NOT NULL CHECK (length(trim(words)) BETWEEN 1 AND 8000),
  question  TEXT CHECK (question IS NULL OR length(question) BETWEEN 1 AND 400),
  typed_at  TEXT NOT NULL,
  CHECK ((comment IS NULL) <> (steer IS NULL))
);`,
`CREATE TRIGGER typed_by_person_written_once BEFORE UPDATE ON typed_by_person
BEGIN
  SELECT RAISE(ABORT, 'who typed a note is written once');
END;
CREATE TABLE thread_turn (
  id               TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  thread           TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  seq              INTEGER NOT NULL CHECK (seq >= 1),
  repo             TEXT NOT NULL,
  owner            TEXT NOT NULL,
  owner_generation INTEGER NOT NULL,
  terms_id         INTEGER NOT NULL,
  terms_digest     TEXT NOT NULL,
  level            TEXT NOT NULL CHECK (level IN ('supervised', 'auto', 'full')),
  provider         TEXT NOT NULL CHECK (provider IN ('claude', 'codex')),
  model            TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  billing          TEXT NOT NULL CHECK (billing IN ('subscription', 'api-key')),
  request_key      TEXT NOT NULL CHECK (length(request_key) BETWEEN 1 AND 128),
  holder           TEXT NOT NULL CHECK (length(holder) BETWEEN 1 AND 128),
  admitted_at      TEXT NOT NULL,
  utc_day          TEXT NOT NULL CHECK (utc_day = substr(admitted_at, 1, 10)),
  rail_reserved    INTEGER NOT NULL DEFAULT 0 CHECK (rail_reserved IN (0, 1)),
  status           TEXT NOT NULL CHECK (status IN ('admitted', 'running', 'finished', 'interrupted', 'unknown', 'withdrawn')),
  started_at       TEXT,
  ended_at         TEXT,
  end_detail       TEXT CHECK (end_detail IS NULL OR length(end_detail) <= 2000),
  tokens_in        INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out       INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cost_microusd    INTEGER NOT NULL DEFAULT 0 CHECK (cost_microusd >= 0),
  relay_calls      INTEGER NOT NULL DEFAULT 0 CHECK (relay_calls >= 0),
  cost_basis       TEXT CHECK (cost_basis IS NULL OR cost_basis IN ('measured', 'estimated', 'unknown')),
  CHECK ((status IN ('admitted', 'withdrawn')) = (started_at IS NULL)),
  CHECK ((status IN ('admitted', 'running')) = (ended_at IS NULL)),
  CHECK (status NOT IN ('admitted', 'withdrawn') OR (tokens_in = 0 AND tokens_out = 0 AND cost_microusd = 0 AND relay_calls = 0 AND cost_basis IS NULL)),
  CHECK (status NOT IN ('finished', 'interrupted', 'unknown') OR cost_basis IS NOT NULL),
  UNIQUE (thread, seq)
);
CREATE UNIQUE INDEX thread_turn_request ON thread_turn (thread, request_key) WHERE status <> 'withdrawn';
CREATE UNIQUE INDEX thread_turn_live ON thread_turn (thread) WHERE status IN ('admitted', 'running');
CREATE INDEX thread_turn_day ON thread_turn (utc_day, repo);
CREATE INDEX thread_turn_owner_day ON thread_turn (owner, utc_day);
CREATE TRIGGER thread_turn_written_once BEFORE UPDATE ON thread_turn
WHEN NEW.id IS NOT OLD.id OR NEW.thread IS NOT OLD.thread OR NEW.seq IS NOT OLD.seq OR NEW.repo IS NOT OLD.repo OR NEW.owner IS NOT OLD.owner
  OR NEW.owner_generation IS NOT OLD.owner_generation OR NEW.terms_id IS NOT OLD.terms_id OR NEW.terms_digest IS NOT OLD.terms_digest
  OR NEW.level IS NOT OLD.level OR NEW.provider IS NOT OLD.provider OR NEW.model IS NOT OLD.model OR NEW.billing IS NOT OLD.billing
  OR NEW.request_key IS NOT OLD.request_key OR NEW.holder IS NOT OLD.holder OR NEW.admitted_at IS NOT OLD.admitted_at
  OR NEW.utc_day IS NOT OLD.utc_day OR NEW.rail_reserved IS NOT OLD.rail_reserved
  OR OLD.status = 'withdrawn'
  OR (OLD.status = 'admitted' AND NEW.status NOT IN ('admitted', 'running', 'withdrawn'))
  OR (OLD.status = 'running' AND NEW.status IN ('admitted', 'withdrawn'))
  OR (OLD.status IN ('finished', 'interrupted', 'unknown') AND (NEW.status IS NOT OLD.status OR NEW.ended_at IS NOT OLD.ended_at OR NEW.end_detail IS NOT OLD.end_detail
    OR (NEW.cost_basis IS NOT OLD.cost_basis AND NOT (NEW.cost_basis = 'unknown' OR (NEW.cost_basis = 'estimated' AND OLD.cost_basis = 'measured')))))
  OR (OLD.started_at IS NOT NULL AND NEW.started_at IS NOT OLD.started_at)
  OR NEW.tokens_in < OLD.tokens_in OR NEW.tokens_out < OLD.tokens_out OR NEW.cost_microusd < OLD.cost_microusd OR NEW.relay_calls < OLD.relay_calls
BEGIN
  SELECT RAISE(ABORT, 'a flexible turn is written once, its status only moves forward and its usage only grows');
END;
CREATE TABLE flexible_installation_caps (
  id                        INTEGER PRIMARY KEY CHECK (id = 1),
  live_threads              INTEGER CHECK (live_threads IS NULL OR live_threads BETWEEN 1 AND 1000),
  turns_per_day             INTEGER CHECK (turns_per_day IS NULL OR turns_per_day BETWEEN 1 AND 1000000),
  measured_microusd_per_day INTEGER CHECK (measured_microusd_per_day IS NULL OR measured_microusd_per_day BETWEEN 1 AND 100000000000000),
  updated_by                TEXT NOT NULL,
  updated_at                TEXT NOT NULL
);
CREATE TABLE flexible_thread_launch (
  id           TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  thread       TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  turn         TEXT CHECK (turn IS NULL OR (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*')),
  provider     TEXT NOT NULL CHECK (provider IN ('claude', 'codex', 'gemini', 'openrouter')),
  level        TEXT NOT NULL CHECK (level IN ('supervised', 'auto', 'full')),
  fence_digest TEXT NOT NULL CHECK (length(fence_digest) = 32 AND fence_digest NOT GLOB '*[^0-9a-f]*'),
  holder       TEXT NOT NULL CHECK (length(holder) BETWEEN 1 AND 128),
  host         TEXT NOT NULL,
  machine_id   TEXT,
  boot_id      TEXT,
  marker       TEXT NOT NULL CHECK (length(marker) = 32 AND marker NOT GLOB '*[^0-9a-f]*'),
  leader_pid   INTEGER CHECK (leader_pid IS NULL OR leader_pid > 1),
  leader_start TEXT,
  namespaces   TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(namespaces) AND json_type(namespaces) = 'array'),
  witnesses    TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(witnesses) AND json_type(witnesses) = 'array'),
  state        TEXT NOT NULL CHECK (state IN ('spawning', 'live', 'stopping', 'exited', 'unresolved')),
  started_at   TEXT NOT NULL,
  stop_reason  TEXT CHECK (stop_reason IS NULL OR length(stop_reason) <= 200),
  ended_at     TEXT,
  end_detail   TEXT CHECK (end_detail IS NULL OR length(end_detail) <= 2000),
  network_closed_at TEXT,
  CHECK ((leader_pid IS NULL) = (leader_start IS NULL)),
  CHECK (state NOT IN ('live', 'stopping', 'unresolved') OR leader_pid IS NOT NULL),
  CHECK ((ended_at IS NULL) = (state <> 'exited'))
);
CREATE UNIQUE INDEX flexible_thread_launch_unsettled ON flexible_thread_launch (thread) WHERE state <> 'exited';
CREATE INDEX flexible_thread_launch_holder ON flexible_thread_launch (holder, state);
CREATE TRIGGER flexible_thread_launch_written_once BEFORE UPDATE ON flexible_thread_launch
WHEN NEW.id IS NOT OLD.id OR NEW.thread IS NOT OLD.thread OR NEW.turn IS NOT OLD.turn OR NEW.provider IS NOT OLD.provider OR NEW.level IS NOT OLD.level
  OR NEW.fence_digest IS NOT OLD.fence_digest OR NEW.holder IS NOT OLD.holder OR NEW.host IS NOT OLD.host OR NEW.machine_id IS NOT OLD.machine_id
  OR NEW.boot_id IS NOT OLD.boot_id OR NEW.marker IS NOT OLD.marker OR NEW.started_at IS NOT OLD.started_at
  OR (OLD.leader_pid IS NOT NULL AND (NEW.leader_pid IS NOT OLD.leader_pid OR NEW.leader_start IS NOT OLD.leader_start))
  OR (OLD.network_closed_at IS NOT NULL AND NEW.network_closed_at IS NOT OLD.network_closed_at)
  OR OLD.state = 'exited'
  OR (OLD.state = 'spawning' AND NEW.state NOT IN ('spawning', 'live', 'exited'))
  OR (OLD.state = 'live' AND NEW.state = 'spawning')
  OR (OLD.state IN ('stopping', 'unresolved') AND NEW.state NOT IN ('stopping', 'unresolved', 'exited'))
  OR json_array_length(NEW.namespaces) < json_array_length(OLD.namespaces) OR json_array_length(NEW.witnesses) < json_array_length(OLD.witnesses)
BEGIN
  SELECT RAISE(ABORT, 'a flexible launch is written once, its state only moves forward and what it saw only grows');
END;
CREATE TABLE flexible_relay_grant (
  token_digest TEXT PRIMARY KEY CHECK (length(token_digest) = 64 AND token_digest NOT GLOB '*[^0-9a-f]*'),
  thread       TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  turn         TEXT NOT NULL CHECK (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*'),
  launch       TEXT NOT NULL CHECK (length(launch) = 32 AND launch NOT GLOB '*[^0-9a-f]*'),
  issued_at    TEXT NOT NULL,
  revoked_at   TEXT
);
CREATE INDEX flexible_relay_grant_launch ON flexible_relay_grant (launch, revoked_at);
CREATE TRIGGER flexible_relay_grant_written_once BEFORE UPDATE ON flexible_relay_grant
WHEN NEW.token_digest IS NOT OLD.token_digest OR NEW.thread IS NOT OLD.thread OR NEW.turn IS NOT OLD.turn OR NEW.launch IS NOT OLD.launch OR NEW.issued_at IS NOT OLD.issued_at
  OR OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a relay grant is written once and only revoked');
END;
CREATE TABLE flexible_thread_level (
  thread       TEXT PRIMARY KEY CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  level        TEXT NOT NULL CHECK (level IN ('supervised', 'auto', 'full')),
  set_by       TEXT NOT NULL,
  set_at       TEXT NOT NULL
);
CREATE TABLE thread_relay_call (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  thread        TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  turn          TEXT CHECK (turn IS NULL OR (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*')),
  launch        TEXT NOT NULL CHECK (length(launch) = 32 AND launch NOT GLOB '*[^0-9a-f]*'),
  upstream      TEXT NOT NULL CHECK (upstream IN ('claude')),
  at            TEXT NOT NULL,
  ended_at      TEXT NOT NULL,
  route         TEXT NOT NULL CHECK (route IN ('messages', 'count-tokens', 'other')),
  model         TEXT CHECK (model IS NULL OR length(model) <= 200),
  streamed      INTEGER NOT NULL CHECK (streamed IN (0, 1)),
  status        TEXT NOT NULL CHECK (status IN ('completed', 'incomplete', 'upstream-error', 'redirect-refused', 'aborted', 'refused')),
  reason        TEXT CHECK (reason IS NULL OR (length(reason) BETWEEN 1 AND 40 AND reason NOT GLOB '*[^a-z-]*')),
  http_status   INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  tokens_in     INTEGER NOT NULL DEFAULT 0 CHECK (tokens_in >= 0),
  tokens_out    INTEGER NOT NULL DEFAULT 0 CHECK (tokens_out >= 0),
  cache_read    INTEGER NOT NULL DEFAULT 0 CHECK (cache_read >= 0),
  cache_write   INTEGER NOT NULL DEFAULT 0 CHECK (cache_write >= 0),
  cost_microusd INTEGER NOT NULL DEFAULT 0 CHECK (cost_microusd >= 0),
  cost_basis    TEXT CHECK (cost_basis IS NULL OR cost_basis IN ('measured', 'estimated', 'unknown')),
  detail        TEXT CHECK (detail IS NULL OR length(detail) <= 500), sign_in_person TEXT CHECK (sign_in_person IS NULL OR length(sign_in_person) BETWEEN 1 AND 200), sign_in_generation TEXT CHECK (sign_in_generation IS NULL OR (length(sign_in_generation) = 32 AND sign_in_generation NOT GLOB '*[^0-9a-f]*')), sign_in_refused INTEGER CHECK (sign_in_refused IS NULL OR (sign_in_refused = 1 AND sign_in_person IS NOT NULL AND sign_in_generation IS NOT NULL AND status = 'upstream-error')), sign_in_epoch INTEGER CHECK (sign_in_epoch IS NULL OR sign_in_epoch >= 0),
  CHECK ((status = 'refused') = (reason IS NOT NULL)),
  CHECK (status <> 'refused' OR (tokens_in = 0 AND tokens_out = 0 AND cache_read = 0 AND cache_write = 0 AND cost_microusd = 0 AND cost_basis IS NULL)),
  CHECK (status = 'refused' OR (turn IS NOT NULL AND cost_basis IS NOT NULL))
);
CREATE INDEX thread_relay_call_turn ON thread_relay_call (turn);
CREATE INDEX thread_relay_call_thread ON thread_relay_call (thread, at);
CREATE TRIGGER thread_relay_call_written_once BEFORE UPDATE ON thread_relay_call
BEGIN
  SELECT RAISE(ABORT, 'a relay call is written once');
END;
CREATE TABLE thread_relay_pending (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  thread        TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  turn          TEXT NOT NULL CHECK (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*'),
  launch        TEXT NOT NULL CHECK (length(launch) = 32 AND launch NOT GLOB '*[^0-9a-f]*'),
  holder        TEXT NOT NULL CHECK (length(holder) BETWEEN 1 AND 128),
  relay         TEXT NOT NULL CHECK (length(relay) = 32 AND relay NOT GLOB '*[^0-9a-f]*'),
  route         TEXT NOT NULL CHECK (route IN ('messages', 'count-tokens')),
  reserved_at   TEXT NOT NULL
, sign_in_person TEXT CHECK (sign_in_person IS NULL OR length(sign_in_person) BETWEEN 1 AND 200), sign_in_generation TEXT CHECK (sign_in_generation IS NULL OR (length(sign_in_generation) = 32 AND sign_in_generation NOT GLOB '*[^0-9a-f]*')), sign_in_epoch INTEGER CHECK (sign_in_epoch IS NULL OR sign_in_epoch >= 0));
CREATE INDEX thread_relay_pending_thread ON thread_relay_pending (thread);
CREATE INDEX thread_relay_pending_turn ON thread_relay_pending (turn);
CREATE TRIGGER thread_relay_pending_written_once BEFORE UPDATE ON thread_relay_pending
BEGIN
  SELECT RAISE(ABORT, 'a relay reservation is written once and only cleared');
END;
CREATE TABLE thread_decision (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id      TEXT NOT NULL UNIQUE CHECK (length(decision_id) = 32 AND decision_id NOT GLOB '*[^0-9a-f]*'),
  thread           TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  turn             TEXT NOT NULL CHECK (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*'),
  request          TEXT CHECK (request IS NULL OR (length(request) = 32 AND request NOT GLOB '*[^0-9a-f]*')),
  request_ref      TEXT NOT NULL CHECK (length(request_ref) BETWEEN 1 AND 200),
  source           TEXT NOT NULL CHECK (source IN ('person', 'policy', 'provider')),
  rule             TEXT CHECK (rule IS NULL OR (length(rule) BETWEEN 1 AND 40 AND rule NOT GLOB '*[^a-z-]*')),
  decision         TEXT NOT NULL CHECK (decision IN ('accept', 'decline', 'cancel', 'answer')),
  request_digest   TEXT CHECK (request_digest IS NULL OR (length(request_digest) = 64 AND request_digest NOT GLOB '*[^0-9a-f]*')),
  payload_digest   TEXT CHECK (payload_digest IS NULL OR (length(payload_digest) = 64 AND payload_digest NOT GLOB '*[^0-9a-f]*')),
  connection_id    TEXT NOT NULL CHECK (length(connection_id) = 32 AND connection_id NOT GLOB '*[^0-9a-f]*'),
  state            TEXT NOT NULL CHECK (state IN ('decided', 'sending', 'sent', 'delivered', 'not-sent', 'uncertain')),
  at               TEXT NOT NULL,
  by               TEXT NOT NULL CHECK (length(by) BETWEEN 1 AND 200),
  by_generation    INTEGER,
  attempt_id       TEXT CHECK (attempt_id IS NULL OR (length(attempt_id) = 32 AND attempt_id NOT GLOB '*[^0-9a-f]*')),
  write_started_at TEXT,
  state_at         TEXT NOT NULL,
  detail           TEXT CHECK (detail IS NULL OR length(detail) <= 500),
  CHECK ((source = 'provider') = (request IS NULL)),
  CHECK ((source = 'person') = (by_generation IS NOT NULL)),
  CHECK ((source = 'policy') = (rule IS NOT NULL)),
  CHECK (source <> 'policy' OR decision IN ('decline', 'cancel')),
  CHECK (source = 'provider' OR (request_digest IS NOT NULL AND payload_digest IS NOT NULL)),
  CHECK (source <> 'provider' OR (state = 'delivered' AND decision IN ('accept', 'decline') AND write_started_at IS NULL)),
  CHECK (state <> 'sent' OR write_started_at IS NOT NULL),
  CHECK ((attempt_id IS NULL) = (write_started_at IS NULL)),
  CHECK (write_started_at IS NULL OR state IN ('sending', 'sent', 'delivered', 'uncertain'))
);
CREATE UNIQUE INDEX thread_decision_request ON thread_decision (request) WHERE request IS NOT NULL;
CREATE INDEX thread_decision_turn ON thread_decision (thread, turn);
CREATE INDEX thread_decision_connection ON thread_decision (connection_id, state);
CREATE TRIGGER thread_decision_born BEFORE INSERT ON thread_decision
WHEN NEW.state IS NOT (CASE NEW.source WHEN 'provider' THEN 'delivered' ELSE 'decided' END) OR NEW.write_started_at IS NOT NULL OR NEW.attempt_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a thread decision is born decided (a provider''s observed delivered)');
END;
CREATE TRIGGER thread_decision_written_once BEFORE UPDATE ON thread_decision
WHEN NEW.id IS NOT OLD.id OR NEW.decision_id IS NOT OLD.decision_id OR NEW.thread IS NOT OLD.thread OR NEW.turn IS NOT OLD.turn
  OR NEW.request IS NOT OLD.request OR NEW.request_ref IS NOT OLD.request_ref OR NEW.source IS NOT OLD.source OR NEW.rule IS NOT OLD.rule
  OR NEW.decision IS NOT OLD.decision OR NEW.request_digest IS NOT OLD.request_digest OR NEW.payload_digest IS NOT OLD.payload_digest
  OR NEW.connection_id IS NOT OLD.connection_id OR NEW.at IS NOT OLD.at OR NEW.by IS NOT OLD.by OR NEW.by_generation IS NOT OLD.by_generation
  OR OLD.state IN ('delivered', 'not-sent', 'uncertain')
  OR (OLD.state = 'decided' AND NEW.state NOT IN ('decided', 'sending', 'not-sent', 'uncertain'))
  OR (OLD.state = 'sending' AND NEW.state NOT IN ('sending', 'sent', 'not-sent', 'uncertain'))
  OR (OLD.state = 'sent' AND NEW.state NOT IN ('sent', 'delivered', 'uncertain'))
  OR (OLD.write_started_at IS NOT NULL AND (NEW.write_started_at IS NOT OLD.write_started_at OR NEW.attempt_id IS NOT OLD.attempt_id))
  OR (OLD.write_started_at IS NULL AND NEW.write_started_at IS NOT NULL AND (OLD.state <> 'sending' OR NEW.state <> 'sending'))
BEGIN
  SELECT RAISE(ABORT, 'a thread decision is written once and its state only moves forward');
END;
CREATE TABLE flexible_ship (
  id                  TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  thread              TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  seq                 INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 1000000),
  repo                TEXT NOT NULL CHECK (length(repo) BETWEEN 1 AND 4096),
  base_sha            TEXT NOT NULL CHECK (length(base_sha) IN (40, 64) AND base_sha NOT GLOB '*[^0-9a-f]*'),
  candidate           TEXT NOT NULL CHECK (length(candidate) IN (40, 64) AND candidate NOT GLOB '*[^0-9a-f]*'),
  import_ref          TEXT NOT NULL CHECK (import_ref = 'refs/toolroll/import/' || thread || '/' || seq),
  branch              TEXT NOT NULL CHECK (branch = 'toolroll/code-' || thread),
  branch_before       TEXT CHECK (branch_before IS NULL OR (length(branch_before) IN (40, 64) AND branch_before NOT GLOB '*[^0-9a-f]*')),
  terms_json          TEXT NOT NULL CHECK (length(terms_json) BETWEEN 2 AND 1048576),
  digest              TEXT NOT NULL CHECK (length(digest) = 32 AND digest NOT GLOB '*[^0-9a-f]*'),
  summary_key         TEXT NOT NULL CHECK (length(summary_key) = 32 AND summary_key NOT GLOB '*[^0-9a-f]*'),
  approved_by         TEXT NOT NULL CHECK (length(approved_by) BETWEEN 1 AND 200),
  approved_generation INTEGER NOT NULL,
  proof               TEXT NOT NULL CHECK (proof IN ('password-now', 'sso-now', 'fresh-password', 'fresh-sso', 'session', 'cli-login', 'local-owner')),
  approved_at         TEXT NOT NULL,
  delegation_id       INTEGER NOT NULL,
  state               TEXT NOT NULL CHECK (state IN ('approved', 'refused', 'failed', 'imported', 'removed', 'armed', 'completed', 'merging', 'merged', 'cancelled', 'sent-back')),
  reason              TEXT CHECK (reason IS NULL OR (length(reason) BETWEEN 1 AND 40 AND reason NOT GLOB '*[^a-z-]*')),
  detail              TEXT CHECK (detail IS NULL OR length(detail) <= 2000),
  task_id             TEXT CHECK (task_id IS NULL OR length(task_id) BETWEEN 1 AND 200),
  scope_digest        TEXT CHECK (scope_digest IS NULL OR length(scope_digest) BETWEEN 1 AND 128),
  feedback            TEXT CHECK (feedback IS NULL OR length(feedback) BETWEEN 1 AND 20000),
  merge_head          TEXT CHECK (merge_head IS NULL OR (length(merge_head) IN (40, 64) AND merge_head NOT GLOB '*[^0-9a-f]*')),
  merge_at            TEXT,
  check_receipt       TEXT CHECK (check_receipt IS NULL OR length(check_receipt) BETWEEN 1 AND 128),
  merge_token         TEXT CHECK (merge_token IS NULL OR (length(merge_token) = 32 AND merge_token NOT GLOB '*[^0-9a-f]*')),
  merge_reserved_at   TEXT,
  state_at            TEXT NOT NULL,
  UNIQUE (thread, seq),
  CHECK ((task_id IS NULL) = (scope_digest IS NULL)),
  CHECK ((task_id IS NOT NULL) = (state IN ('armed', 'completed', 'merging', 'merged', 'cancelled', 'sent-back'))),
  CHECK ((merge_head IS NULL) = (merge_at IS NULL) AND (merge_head IS NULL) = (check_receipt IS NULL)),
  CHECK (state NOT IN ('completed', 'merging', 'merged') OR merge_head IS NOT NULL),
  CHECK ((state = 'merging') = (merge_token IS NOT NULL) AND (merge_token IS NULL) = (merge_reserved_at IS NULL)),
  CHECK ((feedback IS NOT NULL) = (state = 'sent-back')),
  CHECK (state NOT IN ('refused', 'failed') OR reason IS NOT NULL)
);
CREATE UNIQUE INDEX flexible_ship_task ON flexible_ship (task_id) WHERE task_id IS NOT NULL;
CREATE INDEX flexible_ship_thread ON flexible_ship (thread, state);
CREATE TRIGGER flexible_ship_born BEFORE INSERT ON flexible_ship
WHEN NEW.state IS NOT 'approved' OR NEW.task_id IS NOT NULL OR NEW.merge_head IS NOT NULL OR NEW.feedback IS NOT NULL OR NEW.reason IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a Flexible ship is born approved');
END;
CREATE TRIGGER flexible_ship_written_once BEFORE UPDATE ON flexible_ship
WHEN NEW.id IS NOT OLD.id OR NEW.thread IS NOT OLD.thread OR NEW.seq IS NOT OLD.seq OR NEW.repo IS NOT OLD.repo OR NEW.base_sha IS NOT OLD.base_sha
  OR NEW.candidate IS NOT OLD.candidate OR NEW.import_ref IS NOT OLD.import_ref OR NEW.branch IS NOT OLD.branch OR NEW.branch_before IS NOT OLD.branch_before
  OR NEW.terms_json IS NOT OLD.terms_json OR NEW.digest IS NOT OLD.digest OR NEW.summary_key IS NOT OLD.summary_key OR NEW.approved_by IS NOT OLD.approved_by
  OR NEW.approved_generation IS NOT OLD.approved_generation OR NEW.proof IS NOT OLD.proof OR NEW.approved_at IS NOT OLD.approved_at
  OR NEW.delegation_id IS NOT OLD.delegation_id
  OR (OLD.task_id IS NOT NULL AND (NEW.task_id IS NOT OLD.task_id OR NEW.scope_digest IS NOT OLD.scope_digest))
  OR (OLD.merge_head IS NOT NULL AND (NEW.merge_head IS NOT OLD.merge_head OR NEW.merge_at IS NOT OLD.merge_at OR NEW.check_receipt IS NOT OLD.check_receipt))
  OR (OLD.state = 'merging' AND NEW.state = 'merging' AND (NEW.merge_token IS NOT OLD.merge_token OR NEW.merge_reserved_at IS NOT OLD.merge_reserved_at))
  OR (OLD.feedback IS NOT NULL AND NEW.feedback IS NOT OLD.feedback)
  OR OLD.state IN ('refused', 'failed', 'removed', 'merged', 'cancelled', 'sent-back')
  OR (OLD.state = 'approved' AND NEW.state NOT IN ('approved', 'refused', 'failed', 'imported'))
  OR (OLD.state = 'imported' AND NEW.state NOT IN ('imported', 'armed', 'removed'))
  OR (OLD.state = 'armed' AND NEW.state NOT IN ('armed', 'completed', 'cancelled', 'sent-back'))
  OR (OLD.state = 'completed' AND NEW.state NOT IN ('completed', 'merging', 'merged', 'cancelled', 'sent-back'))
  OR (OLD.state = 'merging' AND NEW.state NOT IN ('merging', 'merged', 'completed', 'cancelled'))
BEGIN
  SELECT RAISE(ABORT, 'a Flexible ship is written once and its state only moves forward');
END;
CREATE TABLE flexible_ref_snapshot (
  thread    TEXT PRIMARY KEY CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  taken_at  TEXT NOT NULL,
  refs_json TEXT NOT NULL CHECK (length(refs_json) BETWEEN 2 AND 8388608),
  digest    TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*')
);
CREATE TABLE task_sizing_setting (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  enabled    INTEGER NOT NULL CHECK (enabled IN (0,1)),
  sizer      TEXT CHECK (sizer IN ('claude','jev')),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE flexible_setting (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  enabled    INTEGER NOT NULL CHECK (enabled IN (0,1)),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE flexible_sign_in (
  person             TEXT NOT NULL CHECK (length(person) BETWEEN 1 AND 200),
  account_generation INTEGER NOT NULL CHECK (account_generation >= 0),
  generation         TEXT NOT NULL CHECK (length(generation) = 32 AND generation NOT GLOB '*[^0-9a-f]*'),
  kind               TEXT NOT NULL CHECK (kind IN ('setup-token')),
  state              TEXT NOT NULL CHECK (state IN ('staged', 'active', 'retiring')),
  save_op            TEXT CHECK (save_op IS NULL OR (length(save_op) = 32 AND save_op NOT GLOB '*[^0-9a-f]*')),
  proof              TEXT NOT NULL CHECK (proof IN ('password-now', 'sso-now', 'restored')),
  staged_at          TEXT NOT NULL,
  retire_after       TEXT,
  activated_at       TEXT,
  retired_at         TEXT,
  check_outcome      TEXT NOT NULL DEFAULT 'not-checked' CHECK (check_outcome IN ('not-checked', 'accepted', 'refused', 'inconclusive', 'unreachable')),
  check_status       INTEGER CHECK (check_status IS NULL OR check_status BETWEEN 100 AND 599),
  checked_at         TEXT,
  PRIMARY KEY (person, generation),
  CHECK ((state = 'staged') = (save_op IS NOT NULL)),
  CHECK (state <> 'staged' OR retire_after IS NOT NULL),
  CHECK (state <> 'active' OR activated_at IS NOT NULL),
  CHECK (state <> 'retiring' OR retired_at IS NOT NULL)
);
CREATE UNIQUE INDEX flexible_sign_in_one_active ON flexible_sign_in (person) WHERE state = 'active';
CREATE TABLE flexible_sign_in_epoch (
  person TEXT PRIMARY KEY CHECK (length(person) BETWEEN 1 AND 200),
  epoch  INTEGER NOT NULL CHECK (epoch >= 1)
);
CREATE INDEX thread_relay_call_sign_in_refused ON thread_relay_call (sign_in_person, sign_in_generation) WHERE sign_in_refused = 1;
CREATE TABLE flexible_stop_request (
  launch       TEXT PRIMARY KEY CHECK (length(launch) = 32 AND launch NOT GLOB '*[^0-9a-f]*'),
  thread       TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  reason       TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 200),
  requested_at TEXT NOT NULL,
  settled_at   TEXT
);
CREATE INDEX flexible_stop_request_open ON flexible_stop_request (thread) WHERE settled_at IS NULL;
CREATE TRIGGER flexible_stop_request_settles_once BEFORE UPDATE ON flexible_stop_request
WHEN NEW.launch IS NOT OLD.launch OR NEW.thread IS NOT OLD.thread OR NEW.reason IS NOT OLD.reason OR NEW.requested_at IS NOT OLD.requested_at
  OR OLD.settled_at IS NOT NULL OR NEW.settled_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'a flexible stop request only ever settles, once');
END;
CREATE TRIGGER flexible_stop_request_kept BEFORE DELETE ON flexible_stop_request
BEGIN
  SELECT RAISE(ABORT, 'a flexible stop request is kept');
END;
CREATE TABLE flexible_turn_dispatch (
  turn               TEXT PRIMARY KEY CHECK (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*'),
  person             TEXT NOT NULL CHECK (length(person) BETWEEN 1 AND 200),
  sign_in_epoch      INTEGER NOT NULL CHECK (sign_in_epoch >= 0),
  account_generation INTEGER NOT NULL CHECK (account_generation >= 0)
);
CREATE TRIGGER flexible_turn_dispatch_written_once BEFORE UPDATE ON flexible_turn_dispatch
BEGIN
  SELECT RAISE(ABORT, 'a flexible turn''s dispatch facts are written once');
END;
CREATE TABLE flexible_thread_meta (
  thread    TEXT PRIMARY KEY CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  title     TEXT CHECK (title IS NULL OR length(title) BETWEEN 1 AND 80),
  ended_at  TEXT,
  ended_by  TEXT CHECK (ended_by IS NULL OR length(ended_by) BETWEEN 1 AND 200),
  end_words TEXT CHECK (end_words IS NULL OR length(end_words) BETWEEN 1 AND 2000),
  tidied_at TEXT,
  CHECK ((ended_at IS NULL) = (ended_by IS NULL)),
  CHECK ((ended_at IS NULL) = (end_words IS NULL)),
  CHECK (tidied_at IS NULL OR ended_at IS NOT NULL)
);
CREATE TRIGGER flexible_thread_meta_written_once BEFORE UPDATE ON flexible_thread_meta
WHEN NEW.thread IS NOT OLD.thread
  OR (OLD.title IS NOT NULL AND NEW.title IS NOT OLD.title)
  OR (OLD.ended_at IS NOT NULL AND (NEW.ended_at IS NOT OLD.ended_at OR NEW.ended_by IS NOT OLD.ended_by OR NEW.end_words IS NOT OLD.end_words))
  OR (OLD.tidied_at IS NOT NULL AND NEW.tidied_at IS NOT OLD.tidied_at)
BEGIN
  SELECT RAISE(ABORT, 'a flexible thread''s title and end are written once, and an end is final');
END;
CREATE TRIGGER flexible_thread_meta_kept BEFORE DELETE ON flexible_thread_meta
BEGIN
  SELECT RAISE(ABORT, 'a flexible thread''s title and end are kept');
END;
CREATE TABLE flexible_ship_laptop (
  ship               TEXT PRIMARY KEY CHECK (length(ship) = 32 AND ship NOT GLOB '*[^0-9a-f]*'),
  owner              TEXT NOT NULL CHECK (length(owner) BETWEEN 1 AND 200),
  local_generation   INTEGER NOT NULL CHECK (local_generation >= 1),
  account_generation INTEGER NOT NULL CHECK (account_generation >= 0),
  consented_at       TEXT NOT NULL
);
CREATE TRIGGER flexible_ship_laptop_written_once BEFORE UPDATE ON flexible_ship_laptop
BEGIN
  SELECT RAISE(ABORT, 'a Ship''s laptop consent is written once');
END;
CREATE TRIGGER flexible_ship_laptop_kept BEFORE DELETE ON flexible_ship_laptop
BEGIN
  SELECT RAISE(ABORT, 'a Ship''s laptop consent is kept');
END;
CREATE TABLE flexible_thread_runtime (
  thread TEXT PRIMARY KEY,
  runtime TEXT NOT NULL CHECK (runtime IN ('stream-json', 'interactive')),
  chosen INTEGER NOT NULL DEFAULT 0 CHECK (chosen IN (0, 1))
);
CREATE TRIGGER flexible_thread_runtime_creation BEFORE INSERT ON flexible_thread_runtime
WHEN NOT EXISTS (SELECT 1 FROM flexible_thread WHERE id = NEW.thread)
  OR (NEW.runtime = 'interactive' AND NOT EXISTS (SELECT 1 FROM flexible_thread WHERE id = NEW.thread AND state = 'preparing'))
BEGIN
  SELECT RAISE(ABORT, 'runtime is chosen at thread creation');
END;
CREATE TRIGGER flexible_thread_runtime_written_once BEFORE UPDATE ON flexible_thread_runtime
WHEN OLD.chosen = 1 OR NEW.thread IS NOT OLD.thread OR NEW.chosen <> 1
  OR NOT EXISTS (SELECT 1 FROM flexible_thread WHERE id = OLD.thread AND state = 'preparing')
BEGIN
  SELECT RAISE(ABORT, 'runtime is immutable');
END;
CREATE TRIGGER flexible_thread_runtime_kept BEFORE DELETE ON flexible_thread_runtime
BEGIN
  SELECT RAISE(ABORT, 'runtime is kept');
END;
CREATE TRIGGER flexible_thread_runtime_default AFTER INSERT ON flexible_thread
BEGIN
  INSERT INTO flexible_thread_runtime (thread, runtime) VALUES (NEW.id, 'stream-json');
END;
CREATE TABLE flexible_interactive_session (
  id TEXT PRIMARY KEY CHECK (length(id) = 32 AND id NOT GLOB '*[^0-9a-f]*'),
  thread TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  launch TEXT NOT NULL UNIQUE CHECK (length(launch) = 32 AND launch NOT GLOB '*[^0-9a-f]*'),
  holder TEXT NOT NULL CHECK (length(holder) BETWEEN 1 AND 128),
  owner TEXT NOT NULL CHECK (length(owner) BETWEEN 1 AND 200),
  account_generation INTEGER NOT NULL CHECK (account_generation >= 0),
  runtime TEXT NOT NULL CHECK (runtime = 'interactive'),
  provider TEXT NOT NULL CHECK (provider = 'claude'),
  billing TEXT NOT NULL CHECK (billing = 'subscription'),
  terms_id INTEGER NOT NULL CHECK (terms_id > 0),
  terms_digest TEXT NOT NULL CHECK (length(terms_digest) = 32 AND terms_digest NOT GLOB '*[^0-9a-f]*'),
  start_key TEXT NOT NULL CHECK (length(start_key) = 32 AND start_key NOT GLOB '*[^0-9a-f]*'),
  message TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level = 'full'),
  model TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  helper_models TEXT NOT NULL CHECK (json_valid(helper_models) AND json_type(helper_models) = 'array'),
  fence_digest TEXT NOT NULL CHECK (length(fence_digest) = 32 AND fence_digest NOT GLOB '*[^0-9a-f]*'),
  network_digest TEXT NOT NULL CHECK (length(network_digest) = 32 AND network_digest NOT GLOB '*[^0-9a-f]*'),
  sign_in_epoch INTEGER NOT NULL CHECK (sign_in_epoch >= 0),
  state TEXT NOT NULL CHECK (state IN ('prepared', 'active', 'ended')),
  prepared_at TEXT NOT NULL,
  activated_at TEXT,
  ended_at TEXT,
  end_reason TEXT CHECK (end_reason IS NULL OR length(end_reason) BETWEEN 1 AND 200),
  CHECK ((state = 'ended') = (ended_at IS NOT NULL)),
  CHECK ((state = 'ended') = (end_reason IS NOT NULL)),
  CHECK (state <> 'active' OR activated_at IS NOT NULL),
  CHECK (state <> 'prepared' OR activated_at IS NULL)
);
CREATE TRIGGER flexible_interactive_session_creation BEFORE INSERT ON flexible_interactive_session
WHEN NEW.state <> 'prepared' OR NEW.activated_at IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM flexible_thread_launch l JOIN flexible_thread t ON t.id = l.thread
    JOIN flexible_thread_runtime r ON r.thread = t.id
    WHERE l.id = NEW.launch AND l.thread = NEW.thread AND l.holder = NEW.holder AND l.turn IS NULL
      AND l.provider = NEW.provider AND l.level = NEW.level AND l.fence_digest = NEW.fence_digest AND l.state = 'spawning'
      AND t.created_by = NEW.owner AND t.state = 'ready' AND r.runtime = 'interactive')
BEGIN
  SELECT RAISE(ABORT, 'interactive authority begins prepared');
END;
CREATE TRIGGER flexible_interactive_session_written_once BEFORE UPDATE ON flexible_interactive_session
WHEN OLD.state = 'ended' OR NEW.id IS NOT OLD.id OR NEW.thread IS NOT OLD.thread OR NEW.launch IS NOT OLD.launch
  OR NEW.holder IS NOT OLD.holder OR NEW.owner IS NOT OLD.owner OR NEW.account_generation IS NOT OLD.account_generation
  OR NEW.runtime IS NOT OLD.runtime OR NEW.provider IS NOT OLD.provider OR NEW.billing IS NOT OLD.billing
  OR NEW.terms_id IS NOT OLD.terms_id OR NEW.terms_digest IS NOT OLD.terms_digest OR NEW.start_key IS NOT OLD.start_key
  OR NEW.message IS NOT OLD.message OR NEW.level IS NOT OLD.level OR NEW.model IS NOT OLD.model OR NEW.helper_models IS NOT OLD.helper_models
  OR NEW.fence_digest IS NOT OLD.fence_digest OR NEW.network_digest IS NOT OLD.network_digest OR NEW.sign_in_epoch IS NOT OLD.sign_in_epoch
  OR NEW.prepared_at IS NOT OLD.prepared_at OR (OLD.activated_at IS NOT NULL AND NEW.activated_at IS NOT OLD.activated_at)
  OR (OLD.state = 'active' AND NEW.state <> 'ended')
  OR (OLD.state = 'prepared' AND NEW.state <> 'active' AND NEW.activated_at IS NOT OLD.activated_at)
BEGIN
  SELECT RAISE(ABORT, 'interactive authority is written once and ends once');
END;
CREATE TRIGGER flexible_interactive_session_kept BEFORE DELETE ON flexible_interactive_session
BEGIN
  SELECT RAISE(ABORT, 'interactive authority is kept');
END;
CREATE TRIGGER flexible_interactive_no_turn BEFORE INSERT ON thread_turn
WHEN EXISTS (SELECT 1 FROM flexible_thread_runtime WHERE thread = NEW.thread AND runtime = 'interactive')
BEGIN
  SELECT RAISE(ABORT, 'interactive sessions do not admit structured turns');
END;
CREATE TRIGGER flexible_interactive_stop AFTER INSERT ON flexible_stop_request
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.requested_at, end_reason = NEW.reason WHERE launch = NEW.launch AND state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_launch_end AFTER UPDATE OF state ON flexible_thread_launch
WHEN NEW.state IN ('stopping', 'unresolved', 'exited')
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = COALESCE(NEW.ended_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    end_reason = COALESCE(NEW.stop_reason, NEW.state) WHERE launch = NEW.id AND state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_threads_off AFTER UPDATE OF enabled ON flexible_setting
WHEN NEW.enabled = 0
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.updated_at, end_reason = 'threads-off' WHERE state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_level_insert AFTER INSERT ON flexible_thread_level
WHEN NEW.level <> 'full'
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.set_at, end_reason = 'level-lowered' WHERE thread = NEW.thread AND state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_level_update AFTER UPDATE OF level ON flexible_thread_level
WHEN NEW.level <> 'full'
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.set_at, end_reason = 'level-lowered' WHERE thread = NEW.thread AND state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_network_insert AFTER INSERT ON project_network
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.updated_at, end_reason = 'network-changed'
    WHERE thread IN (SELECT id FROM flexible_thread WHERE repo = NEW.repo) AND state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_network_update AFTER UPDATE OF network_json ON project_network
WHEN NEW.network_json IS NOT OLD.network_json
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.updated_at, end_reason = 'network-changed'
    WHERE thread IN (SELECT id FROM flexible_thread WHERE repo = NEW.repo) AND state <> 'ended';
END;
CREATE TRIGGER flexible_interactive_terms_end AFTER UPDATE OF ended_at ON flexible_terms
WHEN NEW.ended_at IS NOT NULL
BEGIN
  UPDATE flexible_interactive_session SET state = 'ended', ended_at = NEW.ended_at, end_reason = 'terms-ended' WHERE terms_id = NEW.id AND state <> 'ended';
END;
CREATE UNIQUE INDEX subagent_backup_once ON subagent_turn(backup_of) WHERE backup_of IS NOT NULL;
CREATE TRIGGER subagent_authority_changed AFTER UPDATE OF state, soul, model, codex_backup_model, daily_turns, manager ON subagent
WHEN NEW.state IS NOT OLD.state OR NEW.soul IS NOT OLD.soul OR NEW.model IS NOT OLD.model
  OR NEW.codex_backup_model IS NOT OLD.codex_backup_model OR NEW.daily_turns IS NOT OLD.daily_turns OR NEW.manager IS NOT OLD.manager
BEGIN
  UPDATE subagent SET authority_generation = OLD.authority_generation + 1 WHERE id = NEW.id;
END;
CREATE TRIGGER subagent_policy_changed AFTER UPDATE ON org_policy
BEGIN
  UPDATE subagent SET authority_generation = authority_generation + 1;
END;
CREATE TRIGGER subagent_policy_inserted AFTER INSERT ON org_policy
BEGIN
  UPDATE subagent SET authority_generation = authority_generation + 1;
END;
CREATE TRIGGER subagent_policy_removed AFTER DELETE ON org_policy
BEGIN
  UPDATE subagent SET authority_generation = authority_generation + 1;
END;
CREATE TABLE workspace_identity (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  workspace_id TEXT NOT NULL CHECK (workspace_id GLOB '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-4[0-9a-f][0-9a-f][0-9a-f]-[89ab][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
  recovery_generation TEXT NOT NULL CHECK (length(recovery_generation) = 32 AND recovery_generation NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL
);
CREATE TRIGGER workspace_identity_immutable BEFORE UPDATE OF singleton, workspace_id, created_at ON workspace_identity
WHEN NEW.singleton IS NOT OLD.singleton OR NEW.workspace_id IS NOT OLD.workspace_id OR NEW.created_at IS NOT OLD.created_at
BEGIN
  SELECT RAISE(ABORT, 'workspace identity is immutable');
END;
CREATE TRIGGER workspace_identity_not_deleted BEFORE DELETE ON workspace_identity
BEGIN
  SELECT RAISE(ABORT, 'workspace identity cannot be deleted');
END;
CREATE INDEX action_ledger_action ON action_ledger(action, id) WHERE action = 'checks recovery held';
${V231_LEDGER_RUN_INDEX_DDL};
${V232_ALL_ADDED_DDL.map(ddl => `${ddl};`).join("\n")}
${V237_DDL.map(ddl => `${ddl};`).join("\n")}
${V240_DDL.map(ddl => `${ddl};`).join("\n")}
${V238_DDL.map(ddl => `${ddl};`).join("\n")}
${V233_ALL_ADDED_DDL.map(ddl => `${ddl};`).join("\n")}
CREATE TABLE "phase_config" (
  scope      TEXT NOT NULL,
  phase      TEXT NOT NULL CHECK (phase IN ('plan','build','repair','review')),
  provider   TEXT NOT NULL CHECK (${V196_PROVIDER_CHECK}),
  model      TEXT,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL, ${V236_EFFORT_COLUMN},
  PRIMARY KEY (scope, phase)
);
CREATE TABLE "provider_readiness" (
  runner      TEXT NOT NULL REFERENCES runner(name) ON DELETE CASCADE,
  provider    TEXT NOT NULL CHECK (${V196_PROVIDER_CHECK}),
  state       TEXT NOT NULL CHECK (state IN ('ready','unavailable','unknown')),
  reason      TEXT NOT NULL,
  probe       TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (runner, provider)
);
CREATE TABLE pending_agent_change (
  task_ref           INTEGER PRIMARY KEY REFERENCES task_ref(id),
  phase              TEXT NOT NULL CHECK (phase IN ('plan', 'build')),
  provider           TEXT NOT NULL,
  model              TEXT NOT NULL,
  apply_when         TEXT NOT NULL CHECK (apply_when IN ('next-run', 'restart')),
  saw_digest         TEXT NOT NULL,
  run                INTEGER REFERENCES run(id),
  by                 TEXT NOT NULL,
  local_generation   INTEGER NOT NULL,
  account_generation INTEGER NOT NULL,
  transport          TEXT NOT NULL CHECK (transport IN ('browser', 'terminal')),
  at                 TEXT NOT NULL,
  problem            TEXT
);
CREATE TABLE direct_chat_thread (
  id                  TEXT PRIMARY KEY,
  owner               TEXT NOT NULL,
  local_generation    INTEGER,
  account_generation  INTEGER NOT NULL,
  create_request_id   TEXT,
  title               TEXT NOT NULL,
  repo                TEXT NOT NULL,
  clone_path          TEXT NOT NULL,
  branch              TEXT NOT NULL,
  base_sha            TEXT NOT NULL,
  provider            TEXT NOT NULL CHECK (${V196_DIRECT_CHAT_CHECK}),
  model_id            TEXT NOT NULL,
  provider_session_id TEXT,
  main_dirty_files    TEXT,
  archived_at         TEXT,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL
, git_dir TEXT, config_sha256 TEXT, diff_cache_json TEXT, is_legacy INTEGER NOT NULL DEFAULT 0, effort TEXT NOT NULL DEFAULT '', usage_json TEXT);
CREATE TABLE direct_chat_turn (
  id                      TEXT PRIMARY KEY,
  thread_id               TEXT NOT NULL REFERENCES direct_chat_thread(id) ON DELETE CASCADE,
  seq                     INTEGER NOT NULL,
  request_id              TEXT,
  user_prompt             TEXT NOT NULL,
  switched_from_provider  TEXT,
  log_path                TEXT NOT NULL,
  stderr_path             TEXT NOT NULL,
  byte_offset             INTEGER NOT NULL DEFAULT 0,
  pid                     INTEGER,
  start_identity          TEXT,
  pgid                    INTEGER,
  boot_id                 TEXT,
  status                  TEXT NOT NULL CHECK (status IN ('running', 'completed', 'stopped', 'failed', 'interrupted')),
  assistant_text          TEXT NOT NULL DEFAULT '',
  error_text              TEXT,
  created_at              TEXT NOT NULL,
  finished_at             TEXT, stop_requested_at TEXT, usage_json TEXT,
  UNIQUE (thread_id, seq)
);
CREATE TABLE direct_chat_tool (
  id          TEXT NOT NULL,
  turn_id     TEXT NOT NULL REFERENCES direct_chat_turn(id) ON DELETE CASCADE,
  ordinal     INTEGER NOT NULL,
  name        TEXT NOT NULL,
  detail      TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL CHECK (status IN ('running', 'done', 'error')),
  updated_at  TEXT NOT NULL,
  PRIMARY KEY (turn_id, id)
);
CREATE UNIQUE INDEX idx_direct_chat_thread_create_req
  ON direct_chat_thread(owner, create_request_id)
  WHERE create_request_id IS NOT NULL;
CREATE INDEX idx_direct_chat_thread_owner_updated
  ON direct_chat_thread(owner, updated_at DESC);
CREATE UNIQUE INDEX idx_direct_chat_turn_req
  ON direct_chat_turn(thread_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX idx_direct_chat_turn_running
  ON direct_chat_turn(status)
  WHERE status = 'running';
CREATE TABLE direct_chat_artifact (
  id           TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL REFERENCES direct_chat_thread(id) ON DELETE CASCADE,
  turn_id      TEXT REFERENCES direct_chat_turn(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('output', 'attachment')),
  filename     TEXT NOT NULL,
  mime_type    TEXT NOT NULL,
  byte_size    INTEGER NOT NULL,
  sha256       TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  source_path  TEXT,
  created_at   TEXT NOT NULL
);
CREATE TABLE direct_chat_ship (
  id                  TEXT PRIMARY KEY,
  thread_id           TEXT NOT NULL REFERENCES direct_chat_thread(id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  repo                TEXT NOT NULL,
  mode                TEXT NOT NULL CHECK (mode IN ('ship', 'keep-branch')),
  base_sha            TEXT NOT NULL,
  candidate_sha       TEXT NOT NULL,
  branch              TEXT NOT NULL,
  terms_json          TEXT NOT NULL,
  approved_by         TEXT NOT NULL,
  approved_generation INTEGER NOT NULL,
  local_generation    INTEGER,
  proof               TEXT NOT NULL CHECK (proof IN ('password-now', 'solo-session', 'local-owner')),
  state               TEXT NOT NULL CHECK (state IN ('kept', 'imported', 'armed', 'completed', 'merging', 'merged', 'cancelled', 'failed')),
  task_id             TEXT,
  scope_digest        TEXT,
  pr_url              TEXT,
  detail              TEXT,
  created_at          TEXT NOT NULL,
  state_at            TEXT NOT NULL, merge_token TEXT, merge_reserved_at TEXT,
  UNIQUE (thread_id, seq)
);
CREATE INDEX idx_direct_chat_artifact_thread
  ON direct_chat_artifact(thread_id, created_at ASC);
CREATE INDEX idx_direct_chat_artifact_turn
  ON direct_chat_artifact(turn_id)
  WHERE turn_id IS NOT NULL;
CREATE INDEX idx_direct_chat_ship_active
  ON direct_chat_ship(state)
  WHERE state IN ('armed', 'completed', 'merging');
CREATE UNIQUE INDEX idx_direct_chat_ship_task
  ON direct_chat_ship(task_id)
  WHERE task_id IS NOT NULL;
CREATE TABLE flexible_turn_said (
  turn      TEXT PRIMARY KEY CHECK (length(turn) = 32 AND turn NOT GLOB '*[^0-9a-f]*'),
  thread    TEXT NOT NULL CHECK (length(thread) = 32 AND thread NOT GLOB '*[^0-9a-f]*'),
  seq       INTEGER NOT NULL CHECK (seq >= 1),
  said      TEXT NOT NULL CHECK (length(said) BETWEEN 1 AND 100000),
  said_at   TEXT NOT NULL,
  start_tip TEXT CHECK (start_tip IS NULL OR (length(start_tip) IN (40, 64) AND start_tip NOT GLOB '*[^0-9a-f]*')),
  reply     TEXT CHECK (reply IS NULL OR length(reply) <= 20000),
  files     TEXT CHECK (files IS NULL OR length(files) <= 20000),
  UNIQUE (thread, seq)
);
CREATE TRIGGER flexible_turn_said_written_once BEFORE UPDATE ON flexible_turn_said
WHEN NEW.turn IS NOT OLD.turn OR NEW.thread IS NOT OLD.thread OR NEW.seq IS NOT OLD.seq OR NEW.said IS NOT OLD.said OR NEW.said_at IS NOT OLD.said_at
  OR (OLD.start_tip IS NOT NULL AND NEW.start_tip IS NOT OLD.start_tip)
  OR (OLD.reply IS NOT NULL AND NEW.reply IS NOT OLD.reply)
  OR (OLD.files IS NOT NULL AND NEW.files IS NOT OLD.files)
BEGIN
  SELECT RAISE(ABORT, 'what was said in a flexible turn is written once');
END;
CREATE TABLE skill_library_change (
  revision INTEGER PRIMARY KEY CHECK (revision >= 1),
  actor    TEXT NOT NULL,
  at       TEXT NOT NULL,
  payload  TEXT NOT NULL,
  sha      TEXT NOT NULL,
  source   TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'bundle-import', 'auto-update', 'rollback'))
);
CREATE TRIGGER skill_library_change_no_update BEFORE UPDATE ON skill_library_change
BEGIN
  SELECT RAISE(ABORT, 'Skill library history is immutable');
END;
CREATE TRIGGER skill_library_change_no_delete BEFORE DELETE ON skill_library_change
BEGIN
  SELECT RAISE(ABORT, 'Skill library history is immutable');
END;
CREATE TABLE skill_project_opt_out (
  repo       TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  actor      TEXT NOT NULL,
  at         TEXT NOT NULL,
  PRIMARY KEY (repo, skill_name)
);
${V197_SKILL_BUNDLE_DDL};
CREATE TABLE skill_local_sync (
  tool            TEXT PRIMARY KEY CHECK (tool IN ('claude', 'codex', 'gemini')),
  enabled         INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  target_dir      TEXT,
  installed_json  TEXT NOT NULL DEFAULT '{}',
  synced_revision INTEGER NOT NULL DEFAULT 0,
  synced_at       TEXT,
  updated_by      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);
CREATE TABLE companion_access (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  changed_by TEXT NOT NULL,
  changed_at TEXT NOT NULL,
  hosted_relay TEXT,
  direct_port INTEGER
);
CREATE TABLE companion_host_keys (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  noise_static_priv TEXT NOT NULL,
  noise_static_pub TEXT NOT NULL,
  relay_priv TEXT NOT NULL,
  relay_pub TEXT NOT NULL,
  machine_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE companion_paired_device (
  device_id TEXT PRIMARY KEY,
  account_name TEXT NOT NULL,
  device_name TEXT NOT NULL,
  phone_static_pub TEXT NOT NULL,
  device_relay_pub TEXT NOT NULL,
  device_psk TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  account_generation INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  activated_at TEXT,
  last_seen_at TEXT,
  revoked_at TEXT,
  revoked_reason TEXT CHECK (revoked_reason IS NULL OR revoked_reason IN ('removed', 'password_changed', 'access_changed', 'restored', 'migration', 'contested', 'pairing_failed')),
  CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE TABLE account_passkeys (
  credential_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  user_handle TEXT NOT NULL,
  public_key_spki TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  recovery_generation TEXT NOT NULL,
  revoked_at TEXT
);
CREATE INDEX idx_account_passkeys_owner ON account_passkeys (workspace_id, account_name, recovery_generation);
CREATE TABLE passkey_challenges (
  challenge TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (${V229_PASSKEY_CHALLENGES_KIND_CHECK}),
  workspace_id TEXT NOT NULL,
  account_name TEXT NOT NULL,
  device_id TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  binding_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT
);
CREATE INDEX idx_passkey_challenges_expires ON passkey_challenges (expires_at);
CREATE TABLE device_idempotency (
  device_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  method TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('in_flight', 'completed', 'unknown')),
  outcome_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, idempotency_key)
);
CREATE INDEX idx_device_idempotency_updated ON device_idempotency (device_id, state, updated_at);
CREATE TABLE passkey_approval_policy (
  scope TEXT PRIMARY KEY,
  required INTEGER NOT NULL CHECK (required IN (0, 1)),
  window_minutes INTEGER NOT NULL DEFAULT 15 CHECK (window_minutes IN (0, 15, 60))
);
CREATE TABLE companion_chat_origin (
  message INTEGER PRIMARY KEY,
  device_id TEXT NOT NULL,
  account TEXT NOT NULL,
  account_generation INTEGER NOT NULL,
  workspace_id TEXT NOT NULL,
  recovery_generation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  session INTEGER NOT NULL,
  thread INTEGER NOT NULL,
  thread_key TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (device_id, idempotency_key)
);
CREATE INDEX idx_companion_chat_origin_account ON companion_chat_origin (account, created_at);
CREATE INDEX flow_trigger_event_task ON flow_trigger_event (task) WHERE task IS NOT NULL;
CREATE INDEX notification_delivery_unsettled ON notification_delivery (destination, notification) WHERE delivered_at IS NULL;
CREATE TABLE chat_attachment (
  id TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('phone', 'console', 'lead')),
  device_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file', 'page')),
  source TEXT,
  page INTEGER,
  mime TEXT NOT NULL,
  bytes INTEGER NOT NULL CHECK (bytes > 0),
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready', 'attached', 'retired')),
  thread INTEGER,
  message INTEGER,
  created_at TEXT NOT NULL,
  expires_at TEXT,
  CHECK ((state = 'attached') = (message IS NOT NULL)),
  CHECK ((origin = 'phone') = (device_id IS NOT NULL)),
  CHECK ((kind = 'page') = (source IS NOT NULL AND page IS NOT NULL))
);
CREATE INDEX idx_chat_attachment_message ON chat_attachment (message) WHERE message IS NOT NULL;
CREATE INDEX idx_chat_attachment_account ON chat_attachment (account, state);
CREATE INDEX idx_chat_attachment_sha ON chat_attachment (sha256);
CREATE TABLE companion_upload (
  upload_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL,
  account TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('image', 'file', 'page')),
  source TEXT,
  page INTEGER,
  mime TEXT NOT NULL,
  filename TEXT NOT NULL,
  expected_sha256 TEXT NOT NULL,
  expected_bytes INTEGER NOT NULL CHECK (expected_bytes > 0),
  received INTEGER NOT NULL DEFAULT 0 CHECK (received >= 0 AND received <= expected_bytes),
  state TEXT NOT NULL CHECK (state IN ('uploading', 'done')),
  attachment TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK ((state = 'done') = (attachment IS NOT NULL)),
  UNIQUE (device_id, idempotency_key)
);
CREATE INDEX idx_companion_upload_device ON companion_upload (device_id, state);
CREATE TABLE "decision" (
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
  -- Which racing agent asked (v14); lets one-open-question-per-agent be a
  -- real database rule instead of a hope (finding 28). NULL = ordinary.
  contestant     INTEGER,
  -- Typed closure (v14): 'excluded' = the operator stopped the asking
  -- agent instead of answering. Never a fake option.
  closed_reason  TEXT CHECK (closed_reason IN ('excluded')),
  answered_via   TEXT CHECK (answered_via IN ('cli','web','telegram','slack','discord','teams','phone')),
  choice         TEXT,
  note           TEXT,
  -- v25 held-session linkage. session_turn = the turn whose settlement
  -- produced this park (causal, held runs only). delivered_turn = the
  -- answer turn that claimed delivery into the live session — the
  -- delivery-CAS target: set once (WHERE delivered_turn IS NULL), reverted
  -- only when that turn terminally never reached acceptance.
  session_turn   INTEGER,
  delivered_turn INTEGER
, superseded_reason TEXT CHECK (superseded_reason IN ('scope-changed','cancelled')));
CREATE INDEX decision_attention ON decision (run, id) WHERE state IN ('open','expired');
CREATE INDEX work_open_decision ON decision (run, id DESC) WHERE state <> 'answered' AND answered_at IS NULL;
CREATE UNIQUE INDEX one_open_decision_per_run ON decision (run) WHERE state IN ('open','expired');
CREATE TRIGGER ledger_decision_opened AFTER INSERT ON decision BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.created_at,'system',(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision opened',NEW.state,'work');
END;
CREATE TRIGGER ledger_decision_answered AFTER UPDATE OF answered_at ON decision
WHEN NEW.answered_at IS NOT NULL AND OLD.answered_at IS NULL AND NEW.superseded_reason IS NULL BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.answered_at,COALESCE(NEW.answered_by,'system'),(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision answered',NEW.state,'work');
END;
CREATE TRIGGER ledger_decision_closed AFTER UPDATE OF answered_at ON decision
WHEN NEW.answered_at IS NOT NULL AND OLD.answered_at IS NULL AND NEW.superseded_reason IS NOT NULL BEGIN
  INSERT INTO action_ledger(at,actor,repo,task_id,run_id,action,outcome,source) VALUES (NEW.answered_at,COALESCE(NEW.answered_by,'system'),(SELECT repo FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),(SELECT external_id FROM task_ref WHERE id = (SELECT task_ref FROM run WHERE id = NEW.run)),NEW.run,'decision closed',NEW.superseded_reason,'work');
END;
CREATE TABLE "run_stop" (
  run           INTEGER PRIMARY KEY REFERENCES run(id) ON DELETE CASCADE,
  task_ref      INTEGER NOT NULL REFERENCES task_ref(id) ON DELETE CASCADE,
  requested_by  TEXT NOT NULL,
  requested_via TEXT NOT NULL CHECK (requested_via IN ('cli','web','telegram','slack','discord','teams','phone')),
  requested_at  TEXT NOT NULL,
  settled_at    TEXT,
  settlement    TEXT CHECK (settlement IN ('interrupted','recovered','held','finished')),
  resumed_at    TEXT,
  resumed_by    TEXT,
  resumed_via   TEXT CHECK (resumed_via IN ('cli','web','telegram','slack','discord','teams','phone')),
  CHECK ((settled_at IS NULL) = (settlement IS NULL)),
  CHECK (resumed_at IS NULL OR settled_at IS NOT NULL),
  CHECK ((resumed_at IS NULL) = (resumed_by IS NULL))
);
CREATE INDEX run_stop_by_task ON run_stop (task_ref, requested_at DESC);
CREATE TABLE phone_approval_policy (
  device_id TEXT PRIMARY KEY,
  window_minutes INTEGER NOT NULL CHECK (window_minutes IN (0, 15, 60, 480)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  updated_via TEXT NOT NULL CHECK (updated_via IN ('pairing', 'phone', 'mac'))
);
CREATE TABLE companion_push_token (
  device_id TEXT NOT NULL,
  token_hex TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('alert', 'liveactivity')),
  activity_id TEXT NOT NULL DEFAULT '',
  sandbox INTEGER NOT NULL DEFAULT 0 CHECK (sandbox IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (device_id, kind, activity_id)
);
CREATE INDEX idx_companion_push_token_hex ON companion_push_token (token_hex);
${V196_DIRECT_CHAT_SPEND_DDL};
${V196_DIRECT_CHAT_TOOLS_DDL};
${V196_PI_IMPORT_DDL};
${V196_DIRECT_CHAT_CUSTODY_DDL};
${V199_OWNER_MODE_DDL};
${V199_PENDING_LOCAL_LAND_DDL};
${V205_ALL_ADDED_DDL.join(";\n")};
${V206_ENGINE_DIRTY_TRIGGERS.join(";\n")};
${V210_ALL_ADDED_DDL.join(";\n")};
${V212_ALL_ADDED_DDL.join(";\n")};
${V213_ALL_ADDED_DDL.map(s => s.replace(V213_ROADMAP_ITEM_TASK_RELATION_CHECK, V220_ROADMAP_ITEM_TASK_RELATION_CHECK)).join(";\n")};
${V216_WAIT_UNTIL_LANDED_TRIGGERS.join(";\n")};
${V217_ALL_ADDED_DDL.join(";\n")};
${V218_ALL_ADDED_DDL.join(";\n")};
${V221_ALL_ADDED_DDL.join(";\n")};
${V223_ALL_ADDED_DDL.join(";\n")};
${V224_APPEARANCE_DDL};
${V228_LIST_DDL};
${Object.values(V229_TABLES).join(";\n")};
${Object.values({ ...V225_TABLES, ...V225_INDEXES }).join(";\n")};
${V226_ALL_ADDED_DDL.join(";\n")};
${V241_DDL.map(ddl => `${ddl};`).join("\n")}
INSERT INTO queue_state (id, revision) VALUES (1, 0);
INSERT INTO permission_default (id, mode, updated_at, updated_by) VALUES (1, 'auto', NULL, NULL);
INSERT INTO quality_default (id, mode, updated_at, updated_by) VALUES (1, 'default', NULL, NULL);
INSERT INTO wake (id, seq) VALUES (1, 0);
INSERT INTO chat_digest (provider, every_ms, set_by, set_at, last_sent_at) VALUES ('telegram', NULL, NULL, NULL, NULL);
INSERT INTO confinement_setting (id, unfenced_allowed, updated_at, updated_by) VALUES (1, 0, NULL, NULL);
INSERT INTO code_map_meta (id, run_watermark) VALUES (1, 0);
`
].join("\n");
