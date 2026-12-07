/**
 * Older baselines rebuilt from the current one: each migration's widened CHECKs narrowed back, table by table (the same
 * clause can sit in several tables, so a whole-text replace would narrow the wrong ones). A test holds each result to
 * the shape its release shipped.
 */
import { V196_SKILL_BUNDLE_DDL, V197_SKILL_BUNDLE_DDL } from "../src/plugin-bundles-schema.js";
import { V197_ACP_CHECK_REQUEST_DDL, V198_ACP_CHECK_REQUEST_DDL } from "../src/acp-check-repo-schema.js";
import { V198_PROJECT_NETWORK_DDL, V199_OWNER_MODE_DDL, V199_PENDING_LOCAL_LAND_DDL, V199_PROJECT_NETWORK_DDL } from "../src/fast-owner-schema.js";
import { V200_PROVIDER_LIMIT_SAMPLE_DDL, V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL } from "../src/limit-sample-schema.js";
import { BASELINE_SCHEMA } from "../src/store-baseline.js";
import { V203_CRASH_RECOVERIES_COLUMN } from "../src/run-host-schema.js";
import { V195_WIDENED } from "../src/acp-providers-schema.js";
import { V196_DIRECT_CHAT_CUSTODY_DDL, V196_DIRECT_CHAT_SPEND_DDL, V196_DIRECT_CHAT_TOOLS_DDL, V196_PI_IMPORT_DDL, V196_WIDENED } from "../src/every-agent-schema.js";
import type { DatabaseSync } from "node:sqlite";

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

/** The v199, v198, v197, v196, v195 and v194 baselines, as those releases made a new file. */
/** The v200 baseline: run without v203's crash_recoveries column (v201 and v202 belong to other branches). */
export const v200Schema = (): string => {
  const column = ` ${V203_CRASH_RECOVERIES_COLUMN},`;
  if (BASELINE_SCHEMA.split(column).length !== 2) throw new Error("the schema does not hold v203's column once");
  return BASELINE_SCHEMA.replace(column, "");
};
export const v199Schema = (): string => withoutAdded(withoutAdded(v200Schema(), V200_PROVIDER_LIMIT_SAMPLE_INDEX_DDL), V200_PROVIDER_LIMIT_SAMPLE_DDL);
export const v198Schema = (): string => withoutAdded(withoutAdded(v199Schema().replace(V199_PROJECT_NETWORK_DDL, V198_PROJECT_NETWORK_DDL), V199_OWNER_MODE_DDL), V199_PENDING_LOCAL_LAND_DDL);
export const v197Schema = (): string => v198Schema().replace(V198_ACP_CHECK_REQUEST_DDL, V197_ACP_CHECK_REQUEST_DDL);
export const v196Schema = (): string => v197Schema().replace(V197_SKILL_BUNDLE_DDL, V196_SKILL_BUNDLE_DDL);
export const v195Schema = (): string => narrowSchema(withoutAdded(withoutAdded(withoutAdded(withoutAdded(v196Schema(), V196_DIRECT_CHAT_SPEND_DDL), V196_DIRECT_CHAT_TOOLS_DDL), V196_PI_IMPORT_DDL), V196_DIRECT_CHAT_CUSTODY_DDL), V196_WIDENED);
export const v194Schema = (): string => narrowSchema(v195Schema(), V195_WIDENED);
/** schemaShape of each, as 0.9.132 (v194) through v199 shipped it. */
export const V199_SHAPE_SHA256 = "58022083fd71bec508ecab661ef7198a13a243430bcf7529a7ec2539c96cd345";
export const V194_SHAPE_SHA256 = "cab72771ae29e3e81f3ed95cbabba6aa9e179537e0b47e6afa832f0804000665";
export const V198_SHAPE_SHA256 = "af5b17ca4613f24f7d82dfd9f3f12768acde22b11177482f8799460aee8c0b47";
export const V197_SHAPE_SHA256 = "615c638125d666130ad8585a8f8c9012fe24d5747bc568cb7d16c462d9c8de6f";
export const V196_SHAPE_SHA256 = "da850ce7c5f91652ad87fe07365b61f4fb9cdbbba5acbe3394ad02500b61e2e5";
export const V195_SHAPE_SHA256 = "fca93e1aa01209466a8bc39f97467aee966fe0c25c000df2c13e0060f157956d";

/** Narrows an open file's tables in place (writable_schema, the documented procedure), each in its own table only. */
export function narrowFile(raw: Pick<DatabaseSync, "exec" | "prepare">, widened: Widened): void {
  const cookie = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
  (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
  raw.exec("PRAGMA writable_schema = ON");
  const narrow = raw.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?");
  for (const [table, before, after] of widened) narrow.run(after, before, table);
  raw.exec(`PRAGMA schema_version = ${cookie + 1}`);
  raw.exec("PRAGMA writable_schema = OFF");
  (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(true);
}
