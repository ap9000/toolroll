/**
 * Older baselines rebuilt from the current one: each migration's widened CHECKs narrowed back, table by table (the same
 * clause can sit in several tables, so a whole-text replace would narrow the wrong ones). A test holds each result to
 * the shape its release shipped.
 */
import { V196_SKILL_BUNDLE_DDL, V197_SKILL_BUNDLE_DDL } from "../src/plugin-bundles-schema.js";
import { V197_ACP_CHECK_REQUEST_DDL, V198_ACP_CHECK_REQUEST_DDL } from "../src/acp-check-repo-schema.js";
import { V198_PROJECT_NETWORK_DDL, V199_OWNER_MODE_DDL, V199_PENDING_LOCAL_LAND_DDL, V199_PROJECT_NETWORK_DDL } from "../src/fast-owner-schema.js";
import { V200_PROVIDER_LIMIT_SAMPLE_DDL, V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL } from "../src/limit-sample-schema.js";
import { V205_ALL_ADDED_DDL } from "../src/engine-schema.js";
import { DECISION_V206_CREATE_SQL, V206_ENGINE_DIRTY_TRIGGERS } from "../src/engine-triggers-schema.js";
import { BASELINE_SCHEMA } from "../src/store-baseline.js";
import { V203_CRASH_RECOVERIES_COLUMN } from "../src/run-host-schema.js";
import { V195_WIDENED } from "../src/acp-providers-schema.js";
import { V196_DIRECT_CHAT_CUSTODY_DDL, V196_DIRECT_CHAT_SPEND_DDL, V196_DIRECT_CHAT_TOOLS_DDL, V196_PI_IMPORT_DDL, V196_WIDENED } from "../src/every-agent-schema.js";

type Widened = readonly (readonly [table: string, before: string, after: string])[];

/** `schema` with each table's `after` clause put back to `before`, inside that table's CREATE statement only. */
function narrowSchema(schema: string, widened: Widened): string {
  let out = schema;
  for (const [table, before, after] of widened) {
    const start = out.search(new RegExp(`CREATE TABLE "?${table}"? \\(`));
    if (start < 0) throw new Error(`no ${table} in the schema`);
    const next = out.indexOf("\nCREATE ", start + 1), end = next < 0 ? out.length : next;
    const statement = out.slice(start, end);
    if (statement.split(after).length !== 2) throw new Error(`${table} does not hold its widened clause once`);
    out = out.slice(0, start) + statement.replace(after, before) + out.slice(end);
  }
  return out;
}

/** `schema` without the statements v196 added (it must hold them exactly once). */
function withoutAdded(schema: string, added: string): string {
  const statement = `${added};\n`;
  if (schema.split(statement).length !== 2) throw new Error("the schema does not hold v196's added statements once");
  return schema.replace(statement, "");
}

const V203_EXECUTION_SLOT_DDL = `CREATE TABLE execution_slot (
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
CREATE INDEX execution_slot_live ON execution_slot (runner, state);`;

function replaceOnce(schema: string, from: string, to: string, label: string): string {
  if (schema.split(from).length !== 2) throw new Error(`schema does not hold ${label} once`);
  return schema.replace(from, to);
}

const V205_DECISION_DDL = `CREATE TABLE "decision" (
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
, superseded_reason TEXT CHECK (superseded_reason IN ('scope-changed','cancelled')))`;

/** The v205 baseline, before v206 cleaned dead decision columns and installed engine_dirty coexistence triggers. */
export const v205Schema = (): string => {
  let out = BASELINE_SCHEMA;
  for (const trig of V206_ENGINE_DIRTY_TRIGGERS) out = withoutAdded(out, trig);
  out = replaceOnce(out, DECISION_V206_CREATE_SQL, V205_DECISION_DDL, "v206 decision table");
  return out;
};

/** The v203 baseline, before v205 added the engine tables and removed retired dead tables/columns/indexes. */
export const v203Schema = (): string => {
  let out = v205Schema();
  for (const added of V205_ALL_ADDED_DDL) out = withoutAdded(out, added);
  out = replaceOnce(
    out,
    "CREATE TABLE ceremony_nonce (",
    `${V203_EXECUTION_SLOT_DDL}\nCREATE TABLE ceremony_nonce (`,
    "ceremony_nonce anchor",
  );
  out = replaceOnce(
    out,
    "  build_per_run_microusd   INTEGER,\n  updated_at               TEXT NOT NULL,",
    `  build_per_run_microusd   INTEGER,\n  race_per_agent_microusd  INTEGER,\n  race_total_microusd      INTEGER,\n  -- How many agents compete by default (v16, operator request). Applies\n  -- only where a filing names ONE agent and no explicit count — an\n  -- explicit list or count always wins, and the race digest binds the\n  -- actual lineup either way.\n  race_agents              INTEGER CHECK (race_agents BETWEEN 2 AND 4),\n  updated_at               TEXT NOT NULL,`,
    "spend_defaults retired columns",
  );
  out = replaceOnce(
    out,
    "  phase         TEXT,\n  outcome       TEXT CHECK (outcome IN ('built','failed','refused','parked','no-change','interrupted')),",
    `  phase         TEXT,\n  contestant    INTEGER,\n  -- 'interrupted' (v25) is a held attended session cut down mid-flight —\n  -- fence, expiry, crash custody, or shutdown. A real word, never a\n  -- synthesized park; the one-shot road keeps writing failed/interrupted\n  -- as outcome+reason exactly as before.\n  outcome       TEXT CHECK (outcome IN ('built','failed','refused','parked','no-change','interrupted')),`,
    "run.contestant",
  );
  out = replaceOnce(
    out,
    "  -- one attempt. NULL = ordinary approved/tournament dispatch.\n  started_at    TEXT NOT NULL,",
    "  -- one attempt. NULL = ordinary approved/tournament dispatch.\n  attended_authorization TEXT,\n  started_at    TEXT NOT NULL,",
    "run.attended_authorization",
  );
  out = replaceOnce(
    out,
    "  -- an upgrade never silently changes what an operator's number means.\n  repos           TEXT NOT NULL DEFAULT '[]',",
    "  -- an upgrade never silently changes what an operator's number means.\n  capacity_mode   TEXT NOT NULL DEFAULT 'tasks' CHECK (capacity_mode IN ('tasks','processes')),\n  repos           TEXT NOT NULL DEFAULT '[]',",
    "runner.capacity_mode",
  );
  out = replaceOnce(
    out,
    "CREATE INDEX work_open_decision ON decision (run, id DESC) WHERE state <> 'answered' AND answered_at IS NULL;",
    "CREATE INDEX decision_attention ON decision (run, id) WHERE state IN ('open','expired');\nCREATE INDEX work_open_decision ON decision (run, id DESC) WHERE state <> 'answered' AND answered_at IS NULL;",
    "decision_attention",
  );
  return out;
};

/** The v200 baseline: run without v203's crash_recoveries column (v201 and v202 belong to other branches). */
const v200Schema = (): string => {
  const column = ` ${V203_CRASH_RECOVERIES_COLUMN},`;
  const v203 = v203Schema();
  if (v203.split(column).length !== 2) throw new Error("the schema does not hold v203's column once");
  return v203.replace(column, "");
};
export const v199Schema = (): string => withoutAdded(withoutAdded(v200Schema(), V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL), V200_PROVIDER_LIMIT_SAMPLE_DDL);
export const v198Schema = (): string => withoutAdded(withoutAdded(v199Schema().replace(V199_PROJECT_NETWORK_DDL, V198_PROJECT_NETWORK_DDL), V199_OWNER_MODE_DDL), V199_PENDING_LOCAL_LAND_DDL);
export const v197Schema = (): string => v198Schema().replace(V198_ACP_CHECK_REQUEST_DDL, V197_ACP_CHECK_REQUEST_DDL);
export const v196Schema = (): string => v197Schema().replace(V197_SKILL_BUNDLE_DDL, V196_SKILL_BUNDLE_DDL);
export const v195Schema = (): string => narrowSchema(withoutAdded(withoutAdded(withoutAdded(withoutAdded(v196Schema(), V196_DIRECT_CHAT_SPEND_DDL), V196_DIRECT_CHAT_TOOLS_DDL), V196_PI_IMPORT_DDL), V196_DIRECT_CHAT_CUSTODY_DDL), V196_WIDENED);
export const v194Schema = (): string => narrowSchema(v195Schema(), V195_WIDENED);
/** schemaShape of each, as 0.9.132 (v194) through v205 shipped it. */
export const V205_SHAPE_SHA256 = "3fe5e164c68011d1b30216927b9269063be57f674a5dd203ffbb87be53d6ace7";
export const V203_SHAPE_SHA256 = "953ae2b2e3ba201b2cf0aaee7e33c96ca0954ace0163e9a549e1b6269b1bba56";
export const V199_SHAPE_SHA256 = "58022083fd71bec508ecab661ef7198a13a243430bcf7529a7ec2539c96cd345";
export const V194_SHAPE_SHA256 = "cab72771ae29e3e81f3ed95cbabba6aa9e179537e0b47e6afa832f0804000665";
export const V198_SHAPE_SHA256 = "af5b17ca4613f24f7d82dfd9f3f12768acde22b11177482f8799460aee8c0b47";
export const V197_SHAPE_SHA256 = "615c638125d666130ad8585a8f8c9012fe24d5747bc568cb7d16c462d9c8de6f";
export const V196_SHAPE_SHA256 = "da850ce7c5f91652ad87fe07365b61f4fb9cdbbba5acbe3394ad02500b61e2e5";
export const V195_SHAPE_SHA256 = "fca93e1aa01209466a8bc39f97467aee966fe0c25c000df2c13e0060f157956d";
