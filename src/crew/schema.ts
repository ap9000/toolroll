import type { Database } from "../store.js";

export const V240_STEPS = ["crew-chat"] as const;
export const V240_DDL = [
  `CREATE TABLE crew_board (
  id INTEGER PRIMARY KEY AUTOINCREMENT, lead_thread_id INTEGER NOT NULL REFERENCES lead_thread(id) ON DELETE CASCADE,
  repo TEXT NOT NULL, job TEXT NOT NULL, lead_key TEXT NOT NULL, title TEXT NOT NULL, card INTEGER UNIQUE, enabled INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
  chatter INTEGER NOT NULL DEFAULT 0, task_cost INTEGER NOT NULL DEFAULT 0, unknown_task INTEGER NOT NULL DEFAULT 0,
  unknown_chat INTEGER NOT NULL DEFAULT 0, context_percent REAL, setup_revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE(lead_thread_id,job)
)`,
  "CREATE INDEX crew_lead_jobs ON crew_board(lead_key,id) WHERE enabled=1",
  "CREATE INDEX crew_request ON lead_message(turn) WHERE role='operator'",
  "CREATE INDEX crew_external_task ON task_ref(external_id)",
  "CREATE INDEX crew_revision ON task_ref(revision_of) WHERE revision_of IS NOT NULL",
  "CREATE INDEX crew_sweeps ON lead_sweep(thread,owner,id)",
  "CREATE INDEX crew_project ON crew_board(repo)",
  "CREATE INDEX crew_enabled ON crew_board(lead_thread_id,id) WHERE enabled=1",
  "CREATE INDEX crew_jobs ON crew_board(lead_thread_id,id)",
  `CREATE TABLE crew_member (
  board_id INTEGER NOT NULL REFERENCES crew_board(id) ON DELETE CASCADE, lane_id TEXT NOT NULL UNIQUE REFERENCES task(id) ON DELETE CASCADE,
  task_ref INTEGER NOT NULL UNIQUE REFERENCES task_ref(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'agent',
  joined_after INTEGER NOT NULL DEFAULT 0, offer_run INTEGER, offer_seq INTEGER, offer_kind TEXT,
  read_seq INTEGER NOT NULL DEFAULT 0, visible INTEGER NOT NULL DEFAULT 0, subscriptions TEXT NOT NULL DEFAULT '["mention","reply","overlap","decision"]',
  PRIMARY KEY(board_id,lane_id)
)`,
  `CREATE TABLE crew_post (
  id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES crew_board(id) ON DELETE CASCADE,
  lead_key TEXT NOT NULL, seq INTEGER NOT NULL, author TEXT NOT NULL, kind TEXT NOT NULL, thread_root_id INTEGER, to_lane TEXT, body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 2000),
  files_json TEXT NOT NULL, claim_state TEXT, created_at TEXT NOT NULL, retry TEXT NOT NULL, digest TEXT NOT NULL,
  UNIQUE(board_id,seq), UNIQUE(board_id,author,retry)
)`,
  "CREATE INDEX crew_age ON crew_post(board_id,created_at,id)",
  "CREATE INDEX crew_feed ON crew_post(lead_key,id)",
  "CREATE INDEX crew_kind ON crew_post(board_id,kind,seq)",
  "CREATE INDEX crew_thread ON crew_post(board_id,thread_root_id,seq)",
  "CREATE INDEX crew_public ON crew_post(board_id,to_lane,seq)",
  "CREATE INDEX crew_thread_kind ON crew_post(board_id,thread_root_id,kind,seq)",
  "CREATE INDEX crew_public_kind ON crew_post(board_id,kind,seq) WHERE to_lane IS NULL",
  "CREATE INDEX crew_public_thread ON crew_post(board_id,thread_root_id,seq) WHERE to_lane IS NULL",
  "CREATE INDEX crew_public_both ON crew_post(board_id,thread_root_id,kind,seq) WHERE to_lane IS NULL",
  "CREATE INDEX crew_rate ON crew_post(board_id,author,created_at)",
  `CREATE TABLE crew_claim (
  board_id INTEGER NOT NULL, lane_id TEXT NOT NULL, path TEXT NOT NULL, post_id INTEGER NOT NULL REFERENCES crew_post(id) ON DELETE CASCADE,
  lease_generation INTEGER NOT NULL, expires_at TEXT NOT NULL, released_at TEXT,
  PRIMARY KEY(board_id,path,lane_id), FOREIGN KEY(board_id,lane_id) REFERENCES crew_member ON DELETE CASCADE
)`,
  "CREATE INDEX crew_active ON crew_claim(board_id,path,lane_id) WHERE released_at IS NULL",
  "CREATE INDEX crew_expiry ON crew_claim(board_id,expires_at) WHERE released_at IS NULL",
  "CREATE INDEX crew_claim_member ON crew_claim(board_id,lane_id)",
  "CREATE INDEX crew_by_post ON crew_claim(post_id,path)",
  `CREATE TABLE crew_overlap (
  post INTEGER NOT NULL REFERENCES crew_post(id) ON DELETE CASCADE, other INTEGER NOT NULL, lane TEXT NOT NULL, path TEXT NOT NULL,
  PRIMARY KEY(post,other,path)
)`,
  "CREATE INDEX crew_other ON crew_overlap(other)",
  `CREATE TABLE crew_wake (
  board_id INTEGER NOT NULL, lane_id TEXT NOT NULL, post_seq INTEGER NOT NULL, reason TEXT, ordinal INTEGER NOT NULL, delivered_at TEXT, kind TEXT NOT NULL, root INTEGER,
  FOREIGN KEY(board_id,post_seq) REFERENCES crew_post(board_id,seq) ON DELETE CASCADE,
  PRIMARY KEY(board_id,lane_id,post_seq), FOREIGN KEY(board_id,lane_id) REFERENCES crew_member ON DELETE CASCADE
)`,
  "CREATE INDEX crew_post_wakes ON crew_wake(board_id,post_seq)",
  "CREATE INDEX crew_pending ON crew_wake(board_id,lane_id,post_seq) WHERE reason IS NOT NULL AND delivered_at IS NULL",
  "CREATE INDEX crew_relevant ON crew_wake(board_id,lane_id,post_seq) WHERE reason IS NOT NULL",
  "CREATE INDEX crew_replies ON crew_wake(board_id,lane_id,root,post_seq)",
  "CREATE INDEX crew_thread_filter ON crew_wake(board_id,lane_id,root,kind,post_seq)",
  "CREATE INDEX crew_filter ON crew_wake(board_id,lane_id,kind,post_seq)",
  `CREATE TABLE crew_spend (
  board_id INTEGER NOT NULL REFERENCES crew_board(id) ON DELETE CASCADE, lane_id TEXT NOT NULL, turn_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('task','chatter')), microusd INTEGER, PRIMARY KEY(board_id,lane_id,turn_id)
)`,
  `CREATE TABLE crew_pin (
  account TEXT NOT NULL REFERENCES approver(name) ON DELETE CASCADE, position INTEGER NOT NULL CHECK(position BETWEEN 0 AND 19),
  lead TEXT REFERENCES team_lead(id) ON DELETE CASCADE, thread INTEGER REFERENCES lead_thread(id) ON DELETE CASCADE,
  CHECK((lead IS NULL) <> (thread IS NULL)), PRIMARY KEY(account,position), UNIQUE(account,lead), UNIQUE(account,thread)
)`,
  "CREATE INDEX crew_pin_thread ON crew_pin(thread)",
  "CREATE INDEX crew_pin_lead ON crew_pin(lead)",
  "CREATE TRIGGER crew_close AFTER UPDATE OF closed_at ON lead_thread WHEN NEW.closed_at IS NOT NULL BEGIN DELETE FROM crew_pin WHERE thread=NEW.id; END",
  "CREATE TRIGGER crew_unpin AFTER UPDATE OF active ON team_lead_member WHEN NEW.active=0 BEGIN DELETE FROM crew_pin WHERE lead=NEW.lead AND account=NEW.account; END",
  "CREATE TABLE crew_message_setup (message INTEGER PRIMARY KEY REFERENCES lead_message(id) ON DELETE CASCADE, setup TEXT NOT NULL)",
  `CREATE INDEX crew_pending_setup ON lead_proposal(thread,json_extract(payload_json,'$.state.job'),id)
    WHERE state='pending' AND kind='action' AND json_extract(payload_json,'$.operation')='crew_enable'`,
  `CREATE TRIGGER crew_replace_setup AFTER UPDATE OF state ON lead_proposal
    WHEN NEW.state='pending' AND NEW.kind='action' AND json_extract(NEW.payload_json,'$.operation')='crew_enable'
    BEGIN
      UPDATE lead_proposal SET state='expired',resolved_at=NEW.created_at WHERE id=(
        SELECT id FROM lead_proposal WHERE state='pending' AND kind='action' AND json_extract(payload_json,'$.operation')='crew_enable'
          AND thread=NEW.thread AND json_extract(payload_json,'$.state.job')=json_extract(NEW.payload_json,'$.state.job')
          ORDER BY id DESC LIMIT 1 OFFSET 1);
    END`,
  "CREATE INDEX workflow_preview_saved ON workflow_preview(repo,saved_id) WHERE saved_id IS NOT NULL",
  "CREATE INDEX workflow_preview_flow ON workflow_preview(repo,flow_id) WHERE flow_id IS NOT NULL",
];

function saved(db: Database, ddl: string) {
  return db.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(ddl.split(" ")[2]!);
}
export function adoptCrew(db: Database) {
  for (const ddl of V240_DDL) if (!saved(db, ddl)) db.exec(ddl);
}
export function crewShapeProblem(db: Database) {
  for (const ddl of V240_DDL) if (saved(db, ddl)?.["sql"] !== ddl) return `${ddl.split(" ")[2]} is missing or has an unknown shape`;
  return null;
}
