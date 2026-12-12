import type { Database } from "./store.js";

export const V223_STEPS = Object.freeze(["library"] as const);

const sha = (field: string) => `CHECK(length(${field})=64 AND ${field} NOT GLOB '*[^0-9a-f]*')`;
const child = "TEXT NOT NULL REFERENCES library_item(id) ON DELETE CASCADE";
const insert = "INSERT INTO library_search_fts(rowid,title,body) VALUES(new.rowid,new.title,new.body);";
const remove = "INSERT INTO library_search_fts(library_search_fts,rowid,title,body) VALUES('delete',old.rowid,old.title,old.body);";

/** Metadata only. Native objects remain with the service that owns them. */
export const V223_ALL_ADDED_DDL = Object.freeze([
  `CREATE TABLE library_item (
    id TEXT PRIMARY KEY NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('page','deck','canvas','report','reference','file','board')),
    scope TEXT NOT NULL, repo TEXT, project_identity TEXT, owner TEXT,
    audience TEXT NOT NULL DEFAULT 'private' CHECK(audience IN ('private','shared','project')),
    created_by_kind TEXT NOT NULL, actor_ref TEXT, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL DEFAULT 'active', acl_version INTEGER NOT NULL DEFAULT 1 CHECK(acl_version>0),
    visible_from_rev INTEGER NOT NULL DEFAULT 1 CHECK(visible_from_rev>0),
    parent_id TEXT REFERENCES library_item(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT,
    CHECK((scope='general' AND repo IS NULL AND project_identity IS NULL AND audience!='project' AND owner IS NOT NULL)
       OR (scope='project' AND repo IS NOT NULL AND project_identity IS NOT NULL)),
    CHECK(audience!='private' OR owner IS NOT NULL)
  )`,
  "CREATE INDEX library_scope ON library_item(repo,project_identity,updated_at DESC,id)",
  `CREATE TABLE library_origin (
    item_id ${child} PRIMARY KEY, adapter TEXT NOT NULL, scope_key TEXT NOT NULL, native_id TEXT NOT NULL,
    version TEXT NOT NULL, digest TEXT NOT NULL ${sha("digest")}, policy_ref TEXT NOT NULL, availability TEXT NOT NULL,
    UNIQUE(adapter,scope_key,native_id)
  )`,
  `CREATE TABLE library_grant (
    item_id ${child}, account TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('viewer','commenter','editor')),
    since_revision INTEGER NOT NULL CHECK(since_revision>0), acl_version INTEGER NOT NULL, granted_by TEXT NOT NULL,
    granted_at TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY(item_id,account)
  )`,
  `CREATE TABLE library_audience_boundary (
    item_id ${child}, acl_version INTEGER NOT NULL, first_revision INTEGER NOT NULL,
    epoch INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(item_id,acl_version)
  )`,
  `CREATE TABLE library_event (
    item_id ${child}, seq INTEGER NOT NULL, type TEXT NOT NULL, actor TEXT NOT NULL,
    subject_ref TEXT, digest TEXT NOT NULL ${sha("digest")}, at TEXT NOT NULL, PRIMARY KEY(item_id,seq)
  )`,
  `CREATE TABLE library_receipt (
    actor_binding TEXT NOT NULL, verb TEXT NOT NULL, request_id TEXT NOT NULL,
    input_sha TEXT NOT NULL ${sha("input_sha")}, result_ref TEXT NOT NULL, at TEXT NOT NULL,
    PRIMARY KEY(actor_binding,verb,request_id)
  )`,
  `CREATE TABLE library_search_doc (
    rowid INTEGER PRIMARY KEY, item_id ${child}, object_ref TEXT NOT NULL, block_id TEXT,
    revision INTEGER NOT NULL, policy_key TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL
  )`,
  "CREATE INDEX library_search_item ON library_search_doc(item_id,revision)",
  "CREATE VIRTUAL TABLE library_search_fts USING fts5(title,body,content='library_search_doc',content_rowid='rowid',tokenize='unicode61')",
  `CREATE TRIGGER library_search_insert AFTER INSERT ON library_search_doc BEGIN ${insert} END`,
  `CREATE TRIGGER library_search_delete AFTER DELETE ON library_search_doc BEGIN ${remove} END`,
  `CREATE TRIGGER library_search_update AFTER UPDATE ON library_search_doc BEGIN ${remove} ${insert} END`,
  `CREATE TABLE library_index_job (
    adapter TEXT NOT NULL, key TEXT NOT NULL, expected_version TEXT NOT NULL, state TEXT NOT NULL,
    cursor TEXT, PRIMARY KEY(adapter,key)
  )`,
]);

function objects(db: Database) {
  return new Map(db.prepare("SELECT name,sql FROM sqlite_master WHERE name GLOB 'library_*'").all()
    .map(row => [String(row["name"]), row["sql"]]));
}
const nameOf = (ddl: string) => /^CREATE (?:VIRTUAL )?\w+ (\w+)/.exec(ddl)![1]!;

export function libraryShapeProblem(db: Database): string | null {
  const actual = objects(db);
  for (const ddl of V223_ALL_ADDED_DDL) {
    const name = nameOf(ddl);
    if (actual.get(name) !== ddl) return `the ${name} object is missing or has an unknown shape`;
  }
  return null;
}

export function adoptLibrary(db: Database): void {
  // One migration transaction. After an interrupted upgrade only a complete prior step can exist.
  if (objects(db).size === 0) db.exec(V223_ALL_ADDED_DDL.join(";\n"));
  const problem = libraryShapeProblem(db);
  if (problem) throw new Error(problem);
}
