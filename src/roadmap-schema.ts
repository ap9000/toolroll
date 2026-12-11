/** v213: Roadmap tables (boards, columns, items, labels, deps, comments, task links, ordered event log, saved views,
 * idempotency, quotas, and ingest receipts). Strictly additive: older builds never read them, and zero engine_dirty
 * triggers are installed on roadmap edits. */
import { tableSql } from "./acp-providers-schema.js";
import { V213_ROADMAP_ITEM_TASK_RELATION_CHECK, V219_ROADMAP_ITEM_TASK_RELATION_CHECK } from "./move-to-roadmap-schema.js";
import type { Database } from "./store.js";

export const V213_STEPS = Object.freeze(["roadmap"] as const);

export const V213_ROADMAP_BOARD_DDL = `CREATE TABLE roadmap_board (
  id          TEXT PRIMARY KEY,
  repo        TEXT,
  name        TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
)`;

const V213_ROADMAP_COLUMN_DDL = `CREATE TABLE roadmap_column (
  id          TEXT PRIMARY KEY,
  board_id    TEXT NOT NULL REFERENCES roadmap_board(id),
  name        TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('inbox','next_up','in_progress','done','custom')),
  wip_limit   INTEGER CHECK (wip_limit IS NULL OR (wip_limit >= 1 AND wip_limit <= 999)),
  position    REAL NOT NULL,
  archived_at TEXT,
  UNIQUE (board_id, id)
)`;

const V213_ROADMAP_ITEM_DDL = `CREATE TABLE roadmap_item (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  version            INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  board_id           TEXT NOT NULL,
  column_id          TEXT NOT NULL,
  parent_item_id     INTEGER REFERENCES roadmap_item(id),
  repo               TEXT,
  schema_id          TEXT NOT NULL DEFAULT 'item@1',
  title              TEXT NOT NULL,
  body               TEXT NOT NULL DEFAULT '',
  priority           INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1, 2, 3)),
  assignee           TEXT,
  due_at             TEXT,
  links_json         TEXT NOT NULL DEFAULT '[]',
  fields_json        TEXT NOT NULL DEFAULT '{}',
  created_via        TEXT NOT NULL CHECK (created_via IN ('console','cli','mac','companion','tui','lead','mcp-person','mcp-coordinator','auto-review','auto-handoff','import')),
  content_provenance TEXT NOT NULL CHECK (content_provenance IN ('person','lead','agent','external')),
  actor_person       TEXT NOT NULL,
  actor_agent        TEXT,
  origin_auto_review INTEGER NOT NULL DEFAULT 0 CHECK (origin_auto_review IN (0, 1)),
  source_ref         TEXT,
  dedupe_key         TEXT,
  position           REAL NOT NULL,
  last_synced_state  TEXT,
  completed_at       TEXT,
  sync_override_at   TEXT,
  created_at         TEXT NOT NULL,
  updated_at         TEXT NOT NULL,
  archived_at        TEXT,
  archived_by        TEXT,
  archive_reason     TEXT,
  FOREIGN KEY (board_id, column_id) REFERENCES roadmap_column(board_id, id)
)`;

const V213_ROADMAP_ITEM_LABEL_DDL = `CREATE TABLE roadmap_item_label (
  item_id INTEGER NOT NULL REFERENCES roadmap_item(id) ON DELETE CASCADE,
  k       TEXT NOT NULL,
  v       TEXT NOT NULL,
  PRIMARY KEY (item_id, k, v)
)`;

const V213_ROADMAP_ITEM_DEP_DDL = `CREATE TABLE roadmap_item_dep (
  src_item_id  INTEGER NOT NULL REFERENCES roadmap_item(id) ON DELETE CASCADE,
  dst_item_id  INTEGER NOT NULL REFERENCES roadmap_item(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('blocks','relates')),
  actor_person TEXT NOT NULL,
  actor_agent  TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (src_item_id, dst_item_id, kind),
  CHECK (src_item_id <> dst_item_id)
)`;

const V213_ROADMAP_ITEM_COMMENT_DDL = `CREATE TABLE roadmap_item_comment (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id            INTEGER NOT NULL REFERENCES roadmap_item(id) ON DELETE CASCADE,
  body               TEXT NOT NULL,
  actor_person       TEXT NOT NULL,
  actor_agent        TEXT,
  content_provenance TEXT NOT NULL CHECK (content_provenance IN ('person','lead','agent','external')),
  created_at         TEXT NOT NULL,
  archived_at        TEXT
)`;

const V213_ROADMAP_ITEM_TASK_DDL = `CREATE TABLE roadmap_item_task (
  item_id      INTEGER NOT NULL REFERENCES roadmap_item(id) ON DELETE CASCADE,
  task_id      TEXT NOT NULL REFERENCES task(id) ON DELETE CASCADE,
  relation     TEXT NOT NULL CHECK (relation IN ('promoted','follow-up','related')),
  actor_person TEXT NOT NULL,
  actor_agent  TEXT,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (item_id, task_id)
)`;

const V213_ROADMAP_EVENT_DDL = `CREATE TABLE roadmap_event (
  seq          INTEGER PRIMARY KEY AUTOINCREMENT,
  board_id     TEXT NOT NULL REFERENCES roadmap_board(id),
  item_id      INTEGER REFERENCES roadmap_item(id) ON DELETE SET NULL,
  repo         TEXT,
  kind         TEXT NOT NULL CHECK (kind IN ('created','updated','moved','labeled','dep_changed','commented','linked','promoted','synced','archived','restored')),
  actor_person TEXT NOT NULL,
  actor_agent  TEXT,
  detail_json  TEXT NOT NULL DEFAULT '{}',
  created_at   TEXT NOT NULL
)`;

const V213_ROADMAP_VIEW_DDL = `CREATE TABLE roadmap_view (
  id         TEXT PRIMARY KEY,
  board_id   TEXT NOT NULL REFERENCES roadmap_board(id),
  name       TEXT NOT NULL,
  owner      TEXT,
  spec_json  TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  position   REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const V213_ROADMAP_IDEMPOTENCY_DDL = `CREATE TABLE roadmap_idempotency (
  scope          TEXT NOT NULL,
  key            TEXT NOT NULL,
  request_digest TEXT NOT NULL,
  item_id        INTEGER REFERENCES roadmap_item(id) ON DELETE SET NULL,
  task_id        TEXT REFERENCES task(id) ON DELETE SET NULL,
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  PRIMARY KEY (scope, key)
)`;

const V213_ROADMAP_QUOTA_EVENT_DDL = `CREATE TABLE roadmap_quota_event (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  principal_key TEXT NOT NULL,
  cid           TEXT,
  repo          TEXT,
  kind          TEXT NOT NULL,
  created_at    TEXT NOT NULL
)`;

const V213_ROADMAP_INGEST_RECEIPT_DDL = `CREATE TABLE roadmap_ingest_receipt (
  source_kind   TEXT NOT NULL,
  source_run_id TEXT NOT NULL,
  status        TEXT NOT NULL,
  counts_json   TEXT NOT NULL DEFAULT '{}',
  note          TEXT,
  created_at    TEXT NOT NULL,
  PRIMARY KEY (source_kind, source_run_id)
)`;

const V213_TABLES: readonly (readonly [name: string, ddl: string])[] = Object.freeze([
  ["roadmap_board", V213_ROADMAP_BOARD_DDL],
  ["roadmap_column", V213_ROADMAP_COLUMN_DDL],
  ["roadmap_item", V213_ROADMAP_ITEM_DDL],
  ["roadmap_item_label", V213_ROADMAP_ITEM_LABEL_DDL],
  ["roadmap_item_dep", V213_ROADMAP_ITEM_DEP_DDL],
  ["roadmap_item_comment", V213_ROADMAP_ITEM_COMMENT_DDL],
  ["roadmap_item_task", V213_ROADMAP_ITEM_TASK_DDL],
  ["roadmap_event", V213_ROADMAP_EVENT_DDL],
  ["roadmap_view", V213_ROADMAP_VIEW_DDL],
  ["roadmap_idempotency", V213_ROADMAP_IDEMPOTENCY_DDL],
  ["roadmap_quota_event", V213_ROADMAP_QUOTA_EVENT_DDL],
  ["roadmap_ingest_receipt", V213_ROADMAP_INGEST_RECEIPT_DDL],
]);

const V213_INDEXES: readonly (readonly [name: string, ddl: string])[] = Object.freeze([
  ["roadmap_board_global_unique", "CREATE UNIQUE INDEX roadmap_board_global_unique ON roadmap_board (COALESCE(repo, '')) WHERE repo IS NULL"],
  ["roadmap_board_repo_unique", "CREATE UNIQUE INDEX roadmap_board_repo_unique ON roadmap_board (repo) WHERE repo IS NOT NULL"],
  ["roadmap_column_active", "CREATE INDEX roadmap_column_active ON roadmap_column (board_id, position) WHERE archived_at IS NULL"],
  ["roadmap_item_col_pos", "CREATE INDEX roadmap_item_col_pos ON roadmap_item (board_id, column_id, position, id) WHERE archived_at IS NULL"],
  ["roadmap_item_board_repo", "CREATE INDEX roadmap_item_board_repo ON roadmap_item (board_id, repo) WHERE archived_at IS NULL"],
  ["roadmap_item_parent", "CREATE INDEX roadmap_item_parent ON roadmap_item (parent_item_id) WHERE archived_at IS NULL AND parent_item_id IS NOT NULL"],
  ["roadmap_item_dedupe", "CREATE UNIQUE INDEX roadmap_item_dedupe ON roadmap_item (board_id, COALESCE(repo, ''), dedupe_key) WHERE dedupe_key IS NOT NULL"],
  ["roadmap_item_label_kv", "CREATE INDEX roadmap_item_label_kv ON roadmap_item_label (k, v, item_id)"],
  ["roadmap_item_dep_dst", "CREATE INDEX roadmap_item_dep_dst ON roadmap_item_dep (dst_item_id, kind)"],
  ["roadmap_item_comment_item", "CREATE INDEX roadmap_item_comment_item ON roadmap_item_comment (item_id, id) WHERE archived_at IS NULL"],
  ["roadmap_item_task_by_task", "CREATE INDEX roadmap_item_task_by_task ON roadmap_item_task (task_id)"],
  ["roadmap_event_board_seq", "CREATE INDEX roadmap_event_board_seq ON roadmap_event (board_id, seq)"],
  ["roadmap_event_item_seq", "CREATE INDEX roadmap_event_item_seq ON roadmap_event (item_id, seq) WHERE item_id IS NOT NULL"],
  ["roadmap_view_board", "CREATE INDEX roadmap_view_board ON roadmap_view (board_id, owner, position)"],
  ["roadmap_idempotency_exp", "CREATE INDEX roadmap_idempotency_exp ON roadmap_idempotency (expires_at)"],
  ["roadmap_quota_event_lookup", "CREATE INDEX roadmap_quota_event_lookup ON roadmap_quota_event (principal_key, created_at)"],
  ["roadmap_quota_event_cid", "CREATE INDEX roadmap_quota_event_cid ON roadmap_quota_event (cid, created_at) WHERE cid IS NOT NULL"],
]);

export const V213_ALL_ADDED_DDL = Object.freeze([
  ...V213_TABLES.map(([, ddl]) => ddl),
  ...V213_INDEXES.map(([, ddl]) => ddl),
] as const);

const canonical = (sql: string) => sql.replace(/\s+/g, " ").trim();
const indexSql = (db: Database, name: string): string | null => {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name);
  return typeof row?.["sql"] === "string" ? row["sql"] : null;
};

const matchesTable = (name: string, actual: string, ddl: string): boolean => {
  const c = canonical(actual);
  if (c === canonical(ddl)) return true;
  if (name === "roadmap_item_task") {
    return c === canonical(ddl.replace(V213_ROADMAP_ITEM_TASK_RELATION_CHECK, V219_ROADMAP_ITEM_TASK_RELATION_CHECK));
  }
  return false;
};

export function roadmapShapeProblem(db: Database): string | null {
  for (const [name, ddl] of V213_TABLES) {
    const actual = tableSql(db, name);
    if (actual === null || !matchesTable(name, actual, ddl)) return `the ${name} table has an unknown shape`;
  }
  for (const [name, ddl] of V213_INDEXES) {
    const actual = indexSql(db, name);
    if (actual === null || canonical(actual) !== canonical(ddl)) return `the ${name} index has an unknown shape`;
  }
  return null;
}

/** Runs in the store's migration transaction. Creates what's missing; anything else by these names is refused. */
export function adoptRoadmapSchema(db: Database): void {
  for (const [name, ddl] of V213_TABLES) {
    const actual = tableSql(db, name);
    if (actual === null) db.exec(ddl);
    else if (!matchesTable(name, actual, ddl)) throw Error(`the ${name} table has an unknown shape`);
  }
  for (const [name, ddl] of V213_INDEXES) {
    const actual = indexSql(db, name);
    if (actual === null) db.exec(ddl);
    else if (canonical(actual) !== canonical(ddl)) throw Error(`the ${name} index has an unknown shape`);
  }
}
