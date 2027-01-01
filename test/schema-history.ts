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
import { V206_ENGINE_DIRTY_TRIGGERS } from "../src/engine-triggers-schema.js";
import { V209_TASK_AGENT_COLUMNS } from "../src/task-agents-schema.js";
import { V210_ALL_ADDED_DDL } from "../src/lead-step-schema.js";
import { V210_REVIEW_INDEXES, V212_ALL_ADDED_DDL, V212_FINDING_COLUMNS, V212_PASS_KIND_COLUMN, V212_REVIEW_INDEXES } from "../src/review-loop-schema.js";
import { V213_ALL_ADDED_DDL } from "../src/roadmap-schema.js";
import { V214_LOW_DISK_COLUMN, V214_WIDENED } from "../src/storage-policy-schema.js";
import { V215_WIDENED } from "../src/update-passkey-schema.js";
import { V229_TABLES, V229_WIDENED } from "../src/terminal-schema.js";
import { V228_LIST_DDL } from "../src/list-preference-schema.js";
import { V227_WIDENED } from "../src/flow-passkey-schema.js";
import { V214_LANDED_CLEANUP_DDL, V214_TASK_EDGE_DDL, V216_LANDED_CLEANUP_DDL, V216_LANDED_CLEANUP_TASK_INDEX_DDL, V216_TASK_EDGE_DDL, V216_WAIT_UNTIL_LANDED_TRIGGERS } from "../src/wait-until-landed-schema.js";
import { V217_ALL_ADDED_DDL } from "../src/dispatch-skip-schema.js";
import { V218_ALL_ADDED_DDL } from "../src/review-check-schema.js";
import { V219_WIDENED } from "../src/grok-credential-schema.js";
import { V217_TASK_ARCHIVE_DDL, V220_TASK_ARCHIVE_DDL, V220_WIDENED } from "../src/move-to-roadmap-schema.js";
import { V225_TABLES, V225_INDEXES, V225_WIDENED } from "../src/computer-use/schema.js";
import { V224_APPEARANCE_DDL } from "../src/appearance-schema.js";
import { V226_ALL_ADDED_DDL } from "../src/chat-timeline-schema.js";
import { V223_ALL_ADDED_DDL } from "../src/library-schema.js";
import { V221_ALL_ADDED_DDL } from "../src/plan-committee-schema.js";
import { BASELINE_SCHEMA, V230_COLUMNS, V243_COLUMNS } from "../src/store-baseline.js";
import { V231_LEDGER_RUN_INDEX_DDL, V241_DDL } from "../src/query-index-schema.js";
import { V232_ALL_ADDED_DDL, V232_LEAD_THREAD_COLUMNS } from "../src/lead-thread-summary-schema.js";
import { V240_DDL } from "../src/crew/schema.js";
import { V238_DDL } from "../src/lead-pages-schema.js";
import { V237_DDL } from "../src/turbo-schema.js";
import { V236_EFFORT_COLUMN } from "../src/phase-effort-schema.js";
import { V234_LIVE_COLUMN, V234_WORK_COLUMN } from "../src/lead-work-schema.js";
import { V238_MEMORY_SESSION_KIND_CHECK, V239_MEMORY_SESSION_KIND_CHECK } from "../src/memory-session-schema.js";
import { V233_ALL_ADDED_DDL, V233_SESSION_COLUMN } from "../src/web-login-passkey-schema.js";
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

/** `schema` without the statements added in a later migration (it must hold them exactly once). */
function withoutAdded(schema: string, added: string): string {
  const statement = `${added};\n`;
  if (schema.split(statement).length !== 2) throw new Error("the schema does not hold the added statement once");
  return schema.replace(statement, "");
}

/** The v224 baseline (0.9.175 to 0.9.177), before v225 added computer use. */
export const V224_SHAPE_SHA256 = "226a182de051580feb63fa3972dfd26133b8e5029b5452edca55125c626a3970";
/** The v226 baseline (Chat v2 timeline), before v227 let passkey_challenges record 'flow' challenges. */
export const V229_SHAPE_SHA256 = "75388cc954e366ac832182c18de51bb65770ca1983c3e07b32732c23604c7da2";
/** v242 is reserved on a parallel branch. */
export const V241_SHAPE_SHA256 = "cf55d9e434c0a63ce38ffbff303e29627faa54301bae17b4e4c227ea7b0a7054";
export const v241Schema = (): string => narrowSchema(BASELINE_SCHEMA, [["team_lead", "", `, ${V243_COLUMNS.join(", ")}`]]);
/** Before v241 added what a task's chat reads by. */
export const V240_SHAPE_SHA256 = "6bb03b5772c67a1b73eab981843be0dd6647c093fbb40d66a5f57f1a6622f31a";
export const v240Schema = (): string => [...V241_DDL].reverse().reduce(withoutAdded, v241Schema());
export const V239_SHAPE_SHA256 = "32e090ea1fac42024b6ace5a8650a68c6d34936016e5fd36771185a162b31086";
export const v239Schema = (): string => [...V240_DDL].reverse().reduce(withoutAdded, v240Schema());
export const V238_SHAPE_SHA256 = "65b7b205db074e6a46bb777318a895586c08c620012f276405875844fe93223f";
export const v238Schema = (): string => v239Schema().replace(V239_MEMORY_SESSION_KIND_CHECK, V238_MEMORY_SESSION_KIND_CHECK);
export const V237_SHAPE_SHA256 = "6cafdea0f3846e2f9a2d2372a2042830bb6df15f36429c660504d8b93288f037";
export const v237Schema = (): string => [...V238_DDL].reverse().reduce(withoutAdded, v238Schema());

/** Before v237 added Turbo mode's settings and steps. */
export const V236_SHAPE_SHA256 = "40a2c2f1d01b34584769f6dd855d29e381e51b759e342ee2caf5ffa732eea7c6";
export const v236Schema = (): string => [...V237_DDL].reverse().reduce(withoutAdded, v237Schema());
/** Before per-phase effort and the expanded Models gate triggers. */
export const V234_SHAPE_SHA256 = "1ae4f606689ea5bcd1936769b87dd0b07e2d0978a14e85bc3270e59052d3afe5";
export function v234Schema(): string {
  let sql = v236Schema().replaceAll(`, ${V236_EFFORT_COLUMN}`, "");
  for (const ddl of V206_ENGINE_DIRTY_TRIGGERS) if (ddl.includes("engine_dirty_phase_tier_config_")) sql = withoutAdded(sql, ddl);
  return sql.replace("UPDATE OF provider, model, effort ON phase_config", "UPDATE OF provider, model ON phase_config");
}

/** The v233 baseline (0.9.204 and 0.9.205), before v234 saved the work behind a lead answer. */
export const V233_SHAPE_SHA256 = "a5e649968605914f202aa54a304313a77368f69b3035fc23e1e076260af881d6";
export const v233Schema = (): string => v234Schema().replaceAll(`, ${V234_WORK_COLUMN});`, ");").replace(`, ${V234_LIVE_COLUMN});`, ");");
/** The v232 baseline (0.9.202 and 0.9.203), before v233 added sign-in passkeys. */
export const V232_SHAPE_SHA256 = "afc7a9b398d4207e7168981d5115754bc6ad08c2497bf8ef8f282ecb8e24e918";
export const v232Schema = (): string => [...V233_ALL_ADDED_DDL].reverse().reduce(withoutAdded, v233Schema()).replace(`, ${V233_SESSION_COLUMN});`, ");");
export const V231_SHAPE_SHA256 = "d9303674d7ebc2ba218211929817b034ed98727faf27e0ad8e1a77f54e4fa256";
export const v231Schema = (): string =>
  [...V232_ALL_ADDED_DDL].reverse().reduce(withoutAdded, v232Schema())
    .replace(`\n, ${V232_LEAD_THREAD_COLUMNS.join(", ")})`, "\n)");
export const V230_SHAPE_SHA256 = "1b0de2a0360400803a88ea50af09ccb2be37ba916755143d252f8673ac441178";
export const v230Schema = (): string => withoutAdded(v231Schema(), V231_LEDGER_RUN_INDEX_DDL);
export const v229Schema = (): string => v230Schema().replace(`, ${V230_COLUMNS.join(", ")}`, "");
export const V228_SHAPE_SHA256 = "b37b99bb31ad52842d0bc5252cbe8bffc945dc2be53e61b19fa1e6aaf532f075";
export const v228Schema = (): string => Object.values(V229_TABLES).reduce(withoutAdded, narrowSchema(v229Schema(), V229_WIDENED));
export const V227_SHAPE_SHA256 = "69ddaeb25ca043572dc67822c0e8951143dea9877e1c2a38edbca9cb5ecba15e";
export const v227Schema = (): string => withoutAdded(v228Schema(), V228_LIST_DDL);
export const V226_SHAPE_SHA256 = "8ba7544c2a3951c85bce7b86d903658bbfb75b200583ac445e63f55b0a1607ce";
export const v226Schema = (): string => narrowSchema(v227Schema(), V227_WIDENED);
/** The v225 baseline (computer use), before v226 added the Chat v2 timeline tables. */
export const V225_SHAPE_SHA256 = "65906763deb39683dbacdf3ed772f387f01b3820b06429449109f3bb9a82ce2c";
const v225Schema = (): string => [...V226_ALL_ADDED_DDL].reverse().reduce(withoutAdded, v226Schema());

export const v224Schema = (): string => Object.values({ ...V225_TABLES, ...V225_INDEXES }).reduce(withoutAdded,
  narrowSchema(v225Schema(), V225_WIDENED).replace(", cu_socket TEXT", "").replace(", computer_use_json TEXT", ""));

export const V223_SHAPE_SHA256 = "d7b6e21416f813116dcf704dadf4e3b01c6d3e1e5acea3ecfa4eac9120f35f26";
export const v223Schema = (): string => withoutAdded(v224Schema(), V224_APPEARANCE_DDL);

export const V221_SHAPE_SHA256 = "f2c1219bc3541a84db1408f4a16912eb97ed2b6dd23edf5cf7f1943eff675d97";
export const v221Schema = (): string => V223_ALL_ADDED_DDL.reduce(withoutAdded, v223Schema());

/** The v220 baseline, before v221 added task_plan_mode. */
export const v220Schema = (): string => {
  let out = v221Schema();
  for (const added of V221_ALL_ADDED_DDL) out = withoutAdded(out, added);
  return out;
};

/** The v219 baseline, before v220 widened roadmap_item_task.relation and added task_archive.roadmap_item_id. */
export const v219Schema = (): string => {
  const out = narrowSchema(v220Schema(), V220_WIDENED);
  if (out.split(V220_TASK_ARCHIVE_DDL).length !== 2) throw new Error("the schema does not hold v220's task_archive once");
  return out.replace(V220_TASK_ARCHIVE_DDL, V217_TASK_ARCHIVE_DDL);
};

/** The v218 baseline, before v219 widened credential.kind to include 'grok'. */
export const v218Schema = (): string => narrowSchema(v219Schema(), V219_WIDENED);

/** The v217 baseline, before v218 added project_review_check. */
export const v217Schema = (): string => {
  let out = v218Schema();
  for (const added of V218_ALL_ADDED_DDL) out = withoutAdded(out, added);
  return out;
};

/** The v216 baseline, before v217 added dispatch_skip and its indexes. */
export const v216Schema = (): string => withoutAdded(v217Schema(), V217_ALL_ADDED_DDL.join(";\n"));

/** The v215 baseline, before v216 added task_edge.until_landed, landed_cleanup.trusted, landed_cleanup_by_task and its coexistence triggers. */
export const v215Schema = (): string => {
  let out = withoutAdded(withoutAdded(v216Schema(), V216_WAIT_UNTIL_LANDED_TRIGGERS.join(";\n")), V216_LANDED_CLEANUP_TASK_INDEX_DDL);
  if (out.split(V216_TASK_EDGE_DDL).length !== 2) throw new Error("the schema does not hold v216's task_edge once");
  out = out.replace(V216_TASK_EDGE_DDL, V214_TASK_EDGE_DDL);
  if (out.split(V216_LANDED_CLEANUP_DDL).length !== 2) throw new Error("the schema does not hold v216's landed_cleanup once");
  return out.replace(V216_LANDED_CLEANUP_DDL, V214_LANDED_CLEANUP_DDL);
};

/** The v214 baseline, before v215 widened passkey_challenges.kind to include 'update'. */
export const v214Schema = (): string => narrowSchema(v215Schema(), V215_WIDENED);

/** The v213 baseline, before v214 widened checkout_cleanup_setting.idle and added low_disk_gb. */
export const v213Schema = (): string => {
  const base = v214Schema();
  const lowDisk = `, ${V214_LOW_DISK_COLUMN});`;
  if (base.split(lowDisk).length !== 2) throw new Error("the schema does not hold v214's low_disk_gb column once");
  return narrowSchema(base.replace(lowDisk, ");"), V214_WIDENED);
};

/** The v212 baseline, before v213 added the Roadmap tables. */
export const v212Schema = (): string => {
  let out = v213Schema();
  for (const added of V213_ALL_ADDED_DDL) out = withoutAdded(out, added);
  return out;
};

/** The v210 baseline, before v212 added review-loop Slice 1 tables, columns and pass_kind review indexes (v211 belongs to another branch). */
export const v210Schema = (): string => {
  let out = v212Schema();
  for (const added of V212_ALL_ADDED_DDL) out = withoutAdded(out, added);
  for (let i = 0; i < V212_REVIEW_INDEXES.length; i++) {
    const [, after] = V212_REVIEW_INDEXES[i]!;
    const [, before] = V210_REVIEW_INDEXES[i]!;
    if (out.split(after).length !== 2) throw new Error("the schema does not hold v212's review index once");
    out = out.replace(after, before);
  }
  const runCol = `, ${V212_PASS_KIND_COLUMN},`;
  if (out.split(runCol).length !== 2) throw new Error("the schema does not hold v212's run.pass_kind once");
  out = out.replace(runCol, ",");
  const rrCol = `\n, ${V212_PASS_KIND_COLUMN});`;
  if (out.split(rrCol).length !== 2) throw new Error("the schema does not hold v212's review_request.pass_kind once");
  out = out.replace(rrCol, "\n);");
  const findingCols = `\n, ${V212_FINDING_COLUMNS.join(", ")});`;
  if (out.split(findingCols).length !== 2) throw new Error("the schema does not hold v212's finding columns once");
  out = out.replace(findingCols, "\n);");
  return out;
};

/** The v209 baseline, before v210 added lead_step. */
export const v209Schema = (): string => {
  let out = v210Schema();
  for (const added of V210_ALL_ADDED_DDL) out = withoutAdded(out, added);
  return out;
};

/** The v206 baseline, before v209 added task_ref's builder/reviewer columns (v207 and v208 belong to other branches). */
export const v206Schema = (): string => {
  const columns = `, ${V209_TASK_AGENT_COLUMNS.join(", ")}`;
  const v209 = v209Schema();
  if (v209.split(columns).length !== 2) throw new Error("the schema does not hold v209's columns once");
  return v209.replace(columns, "");
};

/** The v205 baseline, before v206 installed engine_dirty coexistence triggers. */
export const v205Schema = (): string => {
  let out = v206Schema();
  for (const trig of V206_ENGINE_DIRTY_TRIGGERS) {
    if (!trig.includes("engine_dirty_phase_tier_config_")) out = withoutAdded(out, trig.replace("UPDATE OF provider, model, effort ON phase_config", "UPDATE OF provider, model ON phase_config"));
  }
  return out;
};

/** The v203 baseline, before v205 added the engine tables. */
export const v203Schema = (): string => {
  let out = v205Schema();
  for (const added of V205_ALL_ADDED_DDL) out = withoutAdded(out, added);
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
/** schemaShape of each, as 0.9.132 (v194) through v219 shipped it. */
export const V219_SHAPE_SHA256 = "445cdd17fa3233089613342e67808e909fefba842f514133c70197e8616b50c8";
export const V218_SHAPE_SHA256 = "c6b9e2e1fbf6da97fe9986061e34da5a9eea07a4de42fb5e7caa5124b9399c5c";
export const V217_SHAPE_SHA256 = "84f807742ec45fc91e1592d832c99cc0904e84baccee3b71592b3b731b8a355c";
export const V216_SHAPE_SHA256 = "669ce67a3ba40d0a34b7d1e12c9f4ba56ff1810f8e3b285e8c60e136e5f083f1";
export const V215_SHAPE_SHA256 = "128511c71e63e0ccf236008f8fd73bcd1d1bc5d2d6271bc3311649a8cc1bb91a";
export const V214_SHAPE_SHA256 = "dea5242a64b07796cb5754210d2ffefe8f52e1238a9ec9674b93b27a2943552c";
export const V213_SHAPE_SHA256 = "1649334b96d0470c6a53226b9e337e3d55871f0e84e0cc032e4397f127cf1f5f";
export const V212_SHAPE_SHA256 = "8d9facf351b540f20cbc94d89d3fe91721672a7bd9b2f89bb74d7bdf3c185ef0";
export const V210_SHAPE_SHA256 = "f85d32c0b5392d4d07af43176b2e417f65f8deac5f65bb9c0dcfc147b7a903db";
export const V209_SHAPE_SHA256 = "7f29539b606f1b2c9612de5230729121d2b913924dc69ce1dbece7fab789b99e";
export const V206_SHAPE_SHA256 = "8d616054c098c42684f2caa1250adfd687ff3795349ce186b7a7b9e63e55375f";
export const V205_SHAPE_SHA256 = "bd0132a50dbfde4b739d78fe564ae65b1ff052aee077014898e93e008cc3970d";
export const V203_SHAPE_SHA256 = "953ae2b2e3ba201b2cf0aaee7e33c96ca0954ace0163e9a549e1b6269b1bba56";
export const V199_SHAPE_SHA256 = "58022083fd71bec508ecab661ef7198a13a243430bcf7529a7ec2539c96cd345";
export const V194_SHAPE_SHA256 = "cab72771ae29e3e81f3ed95cbabba6aa9e179537e0b47e6afa832f0804000665";
export const V198_SHAPE_SHA256 = "af5b17ca4613f24f7d82dfd9f3f12768acde22b11177482f8799460aee8c0b47";
export const V197_SHAPE_SHA256 = "615c638125d666130ad8585a8f8c9012fe24d5747bc568cb7d16c462d9c8de6f";
export const V196_SHAPE_SHA256 = "da850ce7c5f91652ad87fe07365b61f4fb9cdbbba5acbe3394ad02500b61e2e5";
export const V195_SHAPE_SHA256 = "fca93e1aa01209466a8bc39f97467aee966fe0c25c000df2c13e0060f157956d";
