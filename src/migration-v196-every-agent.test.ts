/** v196: every agent can be saved where it is chosen. The CHECK lists match the code's; an upgrade from a true v195 file
 * (and from one whose chat_config an older build widened lazily) keeps every row and lands on the baseline's exact
 * shape; a lead on a Gemini or Grok subscription reserves and finishes a turn; every Direct Chat agent fits its thread
 * row; Pi chats come back from the side file, which goes only after the commit; an unknown shape is refused. */
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { directChatTools, openStore, readSchemaVersion, recordDirectChatTools, SCHEMA_VERSION, UPDATE_SAFE_MIGRATIONS, updateSafeSchema, type ChatProviderId, type SubscriptionChatProviderId } from "./store.js";
import { BASELINE_SCHEMA, BASELINE_SHAPE_SHA256, schemaShape } from "./store-baseline.js";
import { directChatSpendShapeProblem, everyAgentShapeProblem, LAZY_CHAT_CONFIG, piSidecarPath, V196_CHAT_PROVIDERS, V196_DIRECT_CHAT_AGENTS, V196_PROVIDERS, V196_STEPS, V196_WIDENED } from "./every-agent-schema.js";
import { V195_ACP_PROVIDERS } from "./acp-providers-schema.js";
import { PROVIDER_ID_VALUES } from "./contracts/provider.js";
import { subscriptionCredentialKey } from "./converse.js";
import { V195_SHAPE_SHA256, v195Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const fileIn = (name: string) => { const dir = mkdtempSync(join(tmpdir(), "toolroll-v196-")); dirs.push(dir); return join(dir, name); };
const T0 = "2026-12-02T00:00:00.000Z";
const NOW = new Date(T0);
const TABLES = V196_WIDENED.map(([table]) => table);
const ALL_STEPS = ["epoch", "chat-attachments", "phone-via", "phone-approvals", "companion-push-tokens", "acp-providers", ...V196_STEPS, "plugin-bundles", "acp-check-repo", "fast-owner", "limit-samples", "run-crash-recoveries", "engine-base", "engine-triggers", "task-agents", "lead-step", "review-loop-v1", "roadmap", "storage-policy", "passkey-update-verb", "wait-until-landed", "dispatch-skip", "project-review-check", "grok-credential", "move-to-roadmap", "plan-committee", "library", "appearance", "computer-use", "chat-timeline", "passkey-flow-verb", "list-preference", "phone-terminal", "agent-now", "ledger-run-index", "lead-thread-summary", "web-login-passkeys", "lead-work", "phase-effort", "turbo", "lead-pages", "gemini-memory-sessions", "crew-chat", "task-chat-indexes", "lead-profile"];
const PI = "a".repeat(32), GEMINI = "b".repeat(32), CLAUDE = "c".repeat(32);

/** The exact statements the older build ran when a chat_config CHECK failed (removed from setChatConfig in v196). */
const OLD_LAZY_WIDENING = `CREATE TABLE chat_config_new (
          id                      INTEGER PRIMARY KEY CHECK (id = 1),
          provider                TEXT NOT NULL CHECK (provider IN ('anthropic-api','openrouter-api','claude-subscription','codex-subscription','gemini-subscription','grok-subscription')),
          model                   TEXT NOT NULL,
          daily_turns             INTEGER NOT NULL DEFAULT 50,
          weekly_ceiling_microusd INTEGER NOT NULL,
          price_in_microusd       INTEGER,
          price_out_microusd      INTEGER,
          updated_at              TEXT NOT NULL,
          updated_by              TEXT NOT NULL
        );
        INSERT INTO chat_config_new SELECT * FROM chat_config;
        DROP TABLE chat_config;
        ALTER TABLE chat_config_new RENAME TO chat_config;`;

/** A file exactly as the v195 baseline made it (its shape held to the one the v195 build shipped), stamped v195. */
function v195File(options: { lazy?: boolean } = {}): string {
  const file = fileIn("v195.db");
  const db = new DatabaseSync(file);
  try {
    db.exec(v195Schema());
    expect(schemaShape(db as never)).toBe(V195_SHAPE_SHA256);
    db.prepare("INSERT INTO schema_version (version) VALUES (195)").run();
    db.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, ?)").run(randomUUID(), randomBytes(16).toString("hex"), T0);
    db.exec(`INSERT INTO chat_config (id, provider, model, daily_turns, weekly_ceiling_microusd, price_in_microusd, price_out_microusd, updated_at, updated_by) VALUES (1, 'claude-subscription', 'opus', 50, 0, 0, 0, '${T0}', 'alex')`);
    if (options.lazy === true) {
      db.exec(OLD_LAZY_WIDENING);
      db.exec("UPDATE chat_config SET provider = 'gemini-subscription', model = 'gemini-pro'");
    }
  } finally { db.close(); }
  return file;
}

const thread = (db: DatabaseSync, id: string, provider: string) => db.prepare(`INSERT INTO direct_chat_thread (id, owner, account_generation, title, repo, clone_path, branch, base_sha, provider, model_id, created_at, updated_at)
  VALUES (?, 'alex', 1, 'Chat', '/repo', '/clone', 'toolroll/chat', 'abc', ?, 'm', ?, ?)`).run(id, provider, T0, T0);

/** Rows in every widened table, with a rowid gap and an AUTOINCREMENT counter above the highest saved chat turn. */
function seed(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO runner (name, host, credential_hash, capacity, registered_at, heartbeat_at) VALUES ('r1', 'h', 'x', 1, '${T0}', '${T0}');
    INSERT INTO phase_config (scope, phase, provider, model, updated_at, updated_by) VALUES ('installation', 'build', 'grok', NULL, '${T0}', 'alex'), ('/repo', 'plan', 'claude', 'opus', '${T0}', 'alex');
    INSERT INTO phase_tier_config (scope, phase, tier, provider, model, updated_at, updated_by) VALUES ('installation', 'build', 'light', 'gemini', 'flash', '${T0}', 'alex');
    INSERT INTO phase_tier_alternate (scope, phase, tier, provider, model, updated_at, updated_by) VALUES ('installation', 'build', 'routine', 'droid', 'd', '${T0}', 'alex');
    INSERT INTO provider_readiness (runner, provider, state, reason, probe, observed_at) VALUES ('r1', 'claude', 'ready', 'logged in', 'identity', '${T0}');
    INSERT INTO chat_turn (approver, credential_key, provider, model, state, created_at, reserved_microusd) VALUES
      ('alex', 'k', 'claude-subscription', 'opus', 'answered', '${T0}', 0), ('alex', 'k', 'anthropic-api', 's', 'failed', '${T0}', 5), ('alex', 'k', 'codex-subscription', 'g', 'answered', '${T0}', 0);
    DELETE FROM chat_turn WHERE id = 2;
    INSERT INTO chat_turn (approver, credential_key, provider, model, state, created_at, reserved_microusd) VALUES ('alex', 'k', 'openrouter-api', 'o', 'queued', '${T0}', 1);
    DELETE FROM chat_turn WHERE id = 4;
  `);
  thread(db, PI, "gemini");
  thread(db, GEMINI, "gemini");
  thread(db, CLAUDE, "claude");
  db.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, created_at) VALUES (?, ?, 1, 'hi', '', '', 'completed', ?)`).run("d".repeat(32), PI, T0);
}

/** Every row of the widened tables (and Direct Chat turns) with its rowid, and the sequence counters. */
function held(file: string) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return {
      rows: Object.fromEntries([...TABLES, "direct_chat_turn"].map(table => [table, db.prepare(`SELECT rowid AS _rowid, * FROM ${table} ORDER BY rowid`).all().map(row => {
        // Old phase rows must acquire exactly a NULL effort.
        if ((table === "phase_config" || table === "phase_tier_config") && row["effort"] === null) {
          const { effort: _effort, ...rest } = row;
          return rest;
        }
        return row;
      })])),
      sequence: db.prepare("SELECT name, seq FROM sqlite_sequence ORDER BY name").all(),
      // v206 added engine_dirty_* coexistence triggers on dispatch/gate source tables; every v195 index and trigger stays intact.
      objects: db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type <> 'table' AND name NOT LIKE 'engine_dirty_%' AND tbl_name IN (${TABLES.map(() => "?").join(",")}) ORDER BY type, name`).all(...TABLES),
    };
  } finally { db.close(); }
}
const providerOf = (file: string, id: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT provider FROM direct_chat_thread WHERE id = ?").get(id)?.["provider"]; } finally { db.close(); }
};
const writeSidecar = (file: string, text: string) => { mkdirSync(dirname(piSidecarPath(file)), { recursive: true }); writeFileSync(piSidecarPath(file), text); };
const tableSql = (db: DatabaseSync, table: string) => String(db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.["sql"]);

describe("v196: every agent in the provider CHECKs", () => {
  test("the CHECK lists are the code's lists, and BASELINE_SCHEMA declares exactly them", () => {
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(196);
    expect(UPDATE_SAFE_MIGRATIONS).toContain(196);
    expect(updateSafeSchema(195)).toBe(true);
    // The next agent added to the code fails here until a migration widens the CHECKs (and BASELINE_SCHEMA with it).
    expect([...V196_PROVIDERS]).toEqual([...PROVIDER_ID_VALUES]);
    expect([...V196_DIRECT_CHAT_AGENTS]).toEqual([...PROVIDER_ID_VALUES]);
    expect([...PROVIDER_ID_VALUES].sort()).toEqual(["amp", "antigravity", "claude", "cline", "codex", "copilot", "cursor", "droid", "gemini", "goose", "grok", "kiro", "opencode", "openrouter", "pi", "qwen"]);
    expectTypeOf<(typeof V196_CHAT_PROVIDERS)[number]>().toEqualTypeOf<ChatProviderId>();
    // Every provider CHECK naming an ACP agent: the seven v195 tables (four now with Pi) and the Direct Chat thread.
    const declared = new Map<string, string[]>();
    for (const found of BASELINE_SCHEMA.matchAll(/CREATE TABLE "?(\w+)"? \(([\s\S]*?)\n\);/g)) {
      const clauses = [...found[2]!.matchAll(/provider\s+IN\s*\([^)]*\)/g)].map(one => one[0]);
      if (clauses.some(one => V195_ACP_PROVIDERS.some(id => one.includes(`'${id}'`)) || one.includes("-subscription"))) declared.set(found[1]!, clauses);
    }
    const db = new DatabaseSync(":memory:");
    db.exec(BASELINE_SCHEMA);
    expect(everyAgentShapeProblem(db as never)).toBeNull();
    for (const [table, , after] of V196_WIDENED) expect(declared.get(table)).toEqual([after]);
    expect([...declared.keys()].sort()).toEqual([...TABLES, "acp_attestation", "acp_billing", "acp_check_request"].sort());
    db.close();
  });

  test("a v195 file upgrades keeping every row, rowid, counter, index and trigger, and lands on the baseline's exact shape", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    // v195 refused what v196 admits: a Gemini-subscription lead turn and a Pi Direct Chat thread.
    expect(() => raw.exec(`INSERT INTO chat_turn (approver, credential_key, provider, model, state, created_at, reserved_microusd) VALUES ('alex', 'k', 'gemini-subscription', 'g', 'queued', '${T0}', 0)`)).toThrow(/CHECK constraint failed/);
    expect(() => thread(raw, "e".repeat(32), "pi")).toThrow(/CHECK constraint failed/);
    raw.close();
    const before = held(file);
    expect(before.sequence.find(one => one.name === "chat_turn")).toEqual({ name: "chat_turn", seq: 4 });
    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps).toEqual(ALL_STEPS);
      expect(readSchemaVersion(store.handle)).toEqual({ ok: true, version: SCHEMA_VERSION });
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      expect(store.handle.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { store.close(); }
    expect(held(file)).toEqual(before);
    const reopen: string[] = [];
    openStore(file, { migrationStep: step => reopen.push(step) }).close();
    expect(reopen).toEqual([]);
    expect(held(file)).toEqual(before);
  });

  test("a chat_config an older build widened lazily is recognised and rebuilt to the baseline's text, keeping its row", () => {
    const file = v195File({ lazy: true });
    const raw = new DatabaseSync(file, { readOnly: true });
    expect(tableSql(raw, "chat_config").replace(/\s+/g, " ").trim()).toBe(LAZY_CHAT_CONFIG);
    const row = raw.prepare("SELECT * FROM chat_config").all();
    raw.close();
    const store = openStore(file);
    try {
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(store.handle.prepare("SELECT * FROM chat_config").all()).toEqual(row);
      expect(store.getChatConfig()).toMatchObject({ provider: "gemini-subscription", model: "gemini-pro" });
    } finally { store.close(); }
  });

  test.each([
    ["original", "gemini-subscription"], ["original", "grok-subscription"], ["lazily widened", "gemini-subscription"], ["lazily widened", "grok-subscription"],
  ] as const)("on an upgraded v195 file (%s chat_config), a lead on %s saves its setting, reserves and finishes a turn", (shape, provider: SubscriptionChatProviderId) => {
    const store = openStore(v195File({ lazy: shape === "lazily widened" }));
    try {
      store.setChatConfig({ provider, model: "m", dailyTurns: 50, weeklyCeilingMicrousd: 0, priceInMicrousd: 0, priceOutMicrousd: 0 }, "alex", NOW);
      expect(store.getChatConfig()?.provider).toBe(provider);
      const credentialKey = subscriptionCredentialKey(provider);
      // A chat turn on the lead's provider.
      const chat = store.openChatTurn({ approver: "alex", credentialKey, provider, model: "m", reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000 }, NOW);
      if (!chat.ok) throw new Error(chat.reason);
      const started = store.startChatTurn(chat.id, NOW);
      if (!started.ok) throw new Error("start");
      expect(store.finalizeChatTurn(chat.id, started.generation, { state: "answered", settledMicrousd: 0, tokensIn: 1, tokensOut: 1 }, NOW)).toBe(true);
      // A lead turn and its step.
      const session = store.mintLeadSession({ approver: "alex", approverGeneration: 1, credentialKey, ceilingMicrousd: 0, ceilingDigest: "c".repeat(64), termsDigest: "t".repeat(64) }, NOW);
      const leadThread = store.openLeadThread("alex", "c".repeat(64), NOW).thread.id;
      const turn = store.openLeadTurn({ approver: "alex", session, thread: leadThread, credentialKey, reservedMicrousd: 0, dailyTurns: 50, weeklyCeilingMicrousd: 0, deadlineMs: 60_000, provider }, NOW);
      if (!turn.ok) throw new Error(turn.reason);
      const lead = store.startLeadTurn(turn.id, NOW);
      if (!lead.ok) throw new Error("start");
      const step = store.openLeadStep({ leadTurn: turn.id, generation: lead.generation, approver: "alex", credentialKey, provider, model: "m", deadlineMs: 60_000 }, NOW);
      if (!step.ok) throw new Error(step.reason);
      const stepStarted = store.startChatTurn(step.id, NOW);
      if (!stepStarted.ok) throw new Error("step start");
      expect(store.finalizeChatTurn(step.id, stepStarted.generation, { state: "answered", settledMicrousd: 0, tokensIn: 1, tokensOut: 1 }, NOW)).toBe(true);
      expect(store.finalizeLeadTurn(turn.id, lead.generation, { state: "answered", settledMicrousd: 0, tokensIn: 1, tokensOut: 1, message: { text: "Done.", activity: "" } }, NOW)).toBe(true);
      expect(store.handle.prepare("SELECT provider, state FROM chat_turn ORDER BY id").all()).toEqual([{ provider, state: "answered" }, { provider, state: "answered" }]);
    } finally { store.close(); }
  });

  test("every Direct Chat agent and every build provider fits its row after the upgrade; an unknown id is still refused", () => {
    const file = v195File();
    openStore(file).close();
    const db = new DatabaseSync(file);
    try {
      db.exec(`INSERT INTO runner (name, host, credential_hash, capacity, registered_at, heartbeat_at) VALUES ('r1', 'h', 'x', 1, '${T0}', '${T0}')`);
      PROVIDER_ID_VALUES.forEach((agent, n) => thread(db, n.toString(16).padStart(32, "0"), agent));
      expect(db.prepare("SELECT provider FROM direct_chat_thread ORDER BY id").all().map(row => row["provider"])).toEqual([...PROVIDER_ID_VALUES]);
      expect(() => thread(db, "f".repeat(32), "nobody")).toThrow(/CHECK constraint failed/);
      db.prepare("INSERT INTO phase_config (scope, phase, provider, model, updated_at, updated_by) VALUES ('/r', 'build', 'pi', NULL, ?, 'alex')").run(T0);
      db.prepare("INSERT INTO phase_tier_config (scope, phase, tier, provider, model, updated_at, updated_by) VALUES ('/r', 'build', 'strong', 'pi', NULL, ?, 'alex')").run(T0);
      db.prepare("INSERT INTO phase_tier_alternate (scope, phase, tier, provider, model, updated_at, updated_by) VALUES ('/r', 'build', 'strong', 'pi', 'm', ?, 'alex')").run(T0);
      db.prepare("INSERT INTO provider_readiness (runner, provider, state, reason, probe, observed_at) VALUES ('r1', 'pi', 'ready', 'ok', 'identity', ?)").run(T0);
      expect(() => db.prepare("INSERT INTO acp_billing (provider, runner, model, kind, set_at, set_by) VALUES ('pi', 'r1', 'm', 'plan', ?, 'alex')").run(T0)).toThrow(/CHECK constraint failed/);
    } finally { db.close(); }
  });

  test.each(TABLES)("a %s whose provider check is unknown refuses to open, and nothing is changed", table => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    const [, before] = V196_WIDENED.find(([name]) => name === table)!;
    const version = Number(raw.prepare("PRAGMA schema_version").get()?.["schema_version"]);
    (raw as unknown as { enableDefensive?: (on: boolean) => void }).enableDefensive?.(false);
    raw.exec("PRAGMA writable_schema = ON");
    raw.prepare("UPDATE sqlite_master SET sql = replace(sql, ?, ?) WHERE type = 'table' AND name = ?").run(before, before.replace("'codex',", "").replace("'openrouter-api',", ""), table);
    raw.exec(`PRAGMA schema_version = ${version + 1}`);
    raw.exec("PRAGMA writable_schema = OFF");
    raw.close();
    const steps: string[] = [];
    expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(new RegExp(`refusing to open — the ${table} table has an unknown shape`));
    // The build tables are v195's too: its own step refuses them first.
    expect(steps).toEqual(ALL_STEPS.slice(0, ALL_STEPS.indexOf(table.startsWith("p") ? "acp-providers" : "every-agent")));
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readSchemaVersion(after)).toEqual({ ok: true, version: -195 });
      for (const [name, old, widened] of V196_WIDENED) {
        expect(tableSql(after, name)).not.toContain(widened);
        if (name !== table) expect(tableSql(after, name)).toContain(old);
      }
    } finally { after.close(); }
    expect(() => openStore(file)).toThrow(/unknown shape/);
  });

  test("a crash at the widening step leaves v195's tables (the epoch marked), and the next open finishes it", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    const before = held(file);
    expect(() => openStore(file, { migrationStep: step => { if (step === "every-agent") throw new Error("crash-v196"); } })).toThrow(/crash-v196/);
    const half = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readSchemaVersion(half)).toEqual({ ok: true, version: -195 });
      for (const [table, old] of V196_WIDENED) expect(tableSql(half, table)).toContain(old);
      expect(half.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%_v196'").all()).toEqual([]);
    } finally { half.close(); }
    expect(held(file)).toEqual(before);
    const store = openStore(file);
    try { expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256); } finally { store.close(); }
    expect(held(file)).toEqual(before);
  });
});

describe("v196: Direct Chat spend is recorded in its own table", () => {
  test("a file already holding a direct_chat_spend of another shape refuses to open, and nothing is changed", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.exec("CREATE TABLE direct_chat_spend (turn_id TEXT PRIMARY KEY, cost REAL)");
    raw.close();
    const before = held(file);
    const steps: string[] = [];
    expect(() => openStore(file, { migrationStep: step => steps.push(step) })).toThrow(/refusing to open — the direct_chat_spend table has an unknown shape/);
    expect(steps).toEqual(ALL_STEPS.slice(0, ALL_STEPS.indexOf("direct-chat-spend")));
    const after = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readSchemaVersion(after)).toEqual({ ok: true, version: -195 });
      expect(after.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'direct_chat_spend'").all()).toEqual([{ name: "direct_chat_spend" }, { name: "sqlite_autoindex_direct_chat_spend_1" }]);
    } finally { after.close(); }
    expect(held(file)).toEqual(before);
  });

  test("a crash at the spend step leaves no table (the epoch marked); the next open finishes; a v196 file without it refuses", () => {
    const file = v195File();
    expect(() => openStore(file, { migrationStep: step => { if (step === "direct-chat-spend") throw new Error("crash-spend"); } })).toThrow(/crash-spend/);
    const half = new DatabaseSync(file, { readOnly: true });
    try {
      expect(readSchemaVersion(half)).toEqual({ ok: true, version: -195 });
      expect(half.prepare("SELECT name FROM sqlite_master WHERE tbl_name = 'direct_chat_spend'").all()).toEqual([]);
    } finally { half.close(); }
    const steps: string[] = [];
    const store = openStore(file, { migrationStep: step => steps.push(step) });
    try {
      expect(steps).toEqual(ALL_STEPS);
      expect(schemaShape(store.handle)).toBe(BASELINE_SHAPE_SHA256);
      expect(directChatSpendShapeProblem(store.handle)).toBeNull();
    } finally { store.close(); }
    // A v196 stamp is a promise the table is there, with its trigger: one without it is refused, never recreated.
    const raw = new DatabaseSync(file);
    raw.exec("DROP TRIGGER direct_chat_spend_settles_once");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the direct_chat_spend_settles_once trigger is missing/);
  });

  test("the same step records Direct Chat tool deliveries: made with it, and a v196 file without it refuses", () => {
    const file = v195File();
    expect(() => openStore(file, { migrationStep: step => { if (step === "direct-chat-spend") throw new Error("crash-spend"); } })).toThrow(/crash-spend/);
    const half = new DatabaseSync(file, { readOnly: true });
    try { expect(half.prepare("SELECT name FROM sqlite_master WHERE name = 'direct_chat_tool_delivery'").all()).toEqual([]); } finally { half.close(); }
    const store = openStore(file);
    try {
      expect(directChatSpendShapeProblem(store.handle)).toBeNull();
      recordDirectChatTools(store, { turnId: "d".repeat(32), threadId: "e".repeat(32), person: "alex", repo: "/work/shop", agent: "opencode" }, JSON.stringify({ provider: "opencode", tools: [{ name: "notes", digest: "f".repeat(32) }], skipped: [] }), NOW);
      expect(directChatTools(store, "d".repeat(32))).toEqual({ agent: "opencode", tools: [{ name: "notes", digest: "f".repeat(32) }], skipped: [] });
      expect(() => recordDirectChatTools(store, { turnId: "not-a-turn", threadId: "e".repeat(32), person: "alex", repo: "/work/shop", agent: "opencode" }, "{}", NOW)).toThrow(/CHECK/);
    } finally { store.close(); }
    const raw = new DatabaseSync(file);
    raw.exec("DROP TABLE direct_chat_tool_delivery");
    raw.close();
    expect(() => openStore(file)).toThrow(/refusing to open — the direct_chat_tool_delivery table is missing \(Direct Chat tool deliveries can't be recorded\)/);
  });
});

describe("v196: Pi Direct Chats come back from the side file", () => {
  test("the threads the file names are saved as Pi; others are left; the file goes after the commit", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    writeSidecar(file, `${JSON.stringify({ [PI]: "pi", ["9".repeat(32)]: "pi" })}\n`);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openStore(file).close();
    expect([providerOf(file, PI), providerOf(file, GEMINI), providerOf(file, CLAUDE)]).toEqual(["pi", "gemini", "claude"]);
    expect(existsSync(piSidecarPath(file))).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test("no side file: nothing changes and nothing is said", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openStore(file).close();
    expect(providerOf(file, PI)).toBe("gemini");
    expect(warn).not.toHaveBeenCalled();
  });

  test.each([
    ["not JSON", "{ not json"], ["a list", `["${"a".repeat(32)}"]`], ["another agent", JSON.stringify({ ["a".repeat(32)]: "claude" })], ["a bad id", JSON.stringify({ "../x": "pi", ["a".repeat(32)]: "pi" })],
  ])("a damaged side file (%s) changes no row, stays where it is, and is reported", (_kind, text) => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    writeSidecar(file, text);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openStore(file).close();
    expect(providerOf(file, PI)).toBe("gemini");
    expect(readFileSync(piSidecarPath(file), "utf8")).toBe(text);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/couldn't read its list of Pi chats.*still show as Gemini/);
    // Later opens leave it too: never applied, never removed.
    openStore(file).close();
    expect(readFileSync(piSidecarPath(file), "utf8")).toBe(text);
    expect(providerOf(file, PI)).toBe("gemini");
  });

  test("a crash before the Pi step commits changes nothing and keeps the file; the next open restores and removes it", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    writeSidecar(file, JSON.stringify({ [PI]: "pi" }));
    expect(() => openStore(file, { migrationStep: step => { if (step === "pi-threads") throw new Error("crash-pi"); } })).toThrow(/crash-pi/);
    const half = new DatabaseSync(file, { readOnly: true });
    try { expect(readSchemaVersion(half)).toEqual({ ok: true, version: -195 }); } finally { half.close(); }
    expect(providerOf(file, PI)).toBe("gemini");
    expect(existsSync(piSidecarPath(file))).toBe(true);
    const steps: string[] = [];
    openStore(file, { migrationStep: step => steps.push(step) }).close();
    expect(steps).toEqual(ALL_STEPS);
    expect(providerOf(file, PI)).toBe("pi");
    expect(existsSync(piSidecarPath(file))).toBe(false);
  });

  test("a file damaged at the upgrade and repaired later is imported once, for the chats still untouched since, then removed", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    const OTHER = "e".repeat(32), USED = "f".repeat(32);
    thread(raw, OTHER, "gemini");
    thread(raw, USED, "gemini");
    raw.close();
    writeSidecar(file, "{ damaged");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openStore(file).close();
    expect(readFileSync(piSidecarPath(file), "utf8")).toBe("{ damaged");
    const receipts = () => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare("SELECT outcome, file_sha256, threads FROM direct_chat_pi_import ORDER BY id").all(); } finally { db.close(); } };
    expect(receipts()).toEqual([{ outcome: "migrated", file_sha256: null, threads: 0 }]);
    // Since the upgrade: one chat was used as Gemini (a turn after the migration's time), another switched to Claude.
    const db = new DatabaseSync(file);
    db.prepare("UPDATE direct_chat_thread SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = ?").run(USED);
    db.prepare(`INSERT INTO direct_chat_turn (id, thread_id, seq, user_prompt, log_path, stderr_path, status, created_at) VALUES (?, ?, 1, 'hi', '', '', 'completed', '2999-01-01T00:00:00.000Z')`).run("1".repeat(32), USED);
    db.prepare("UPDATE direct_chat_thread SET provider = 'claude' WHERE id = ?").run(GEMINI);
    db.close();
    // The person repairs the file: it names the untouched Pi chats, the used one and the switched one.
    const repaired = JSON.stringify({ [PI]: "pi", [OTHER]: "pi", [USED]: "pi", [GEMINI]: "pi" });
    writeSidecar(file, repaired);
    warn.mockClear();
    openStore(file).close();
    expect([providerOf(file, PI), providerOf(file, OTHER), providerOf(file, USED), providerOf(file, GEMINI)]).toEqual(["pi", "pi", "gemini", "claude"]);
    expect(existsSync(piSidecarPath(file))).toBe(false);
    expect(receipts()).toMatchObject([{ outcome: "migrated" }, { outcome: "imported", threads: 2 }]);
    expect(String(warn.mock.calls[0]?.[0])).toMatch(/restored 2 of them as Pi; 2 were left as they are/);
    // The same file again (restored from a backup, say): proven imported, removed, never applied over later changes.
    const later = new DatabaseSync(file);
    later.prepare("UPDATE direct_chat_thread SET provider = 'gemini' WHERE id = ?").run(OTHER);
    later.close();
    writeSidecar(file, repaired);
    openStore(file).close();
    expect(existsSync(piSidecarPath(file))).toBe(false);
    expect(providerOf(file, OTHER)).toBe("gemini");
    expect(receipts()).toHaveLength(2);
  });

  test("a damaged file is never removed, on the upgrade or any later open; a database made new keeps a stray file and says so", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    writeSidecar(file, "[1]");
    vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i += 1) { openStore(file).close(); expect(readFileSync(piSidecarPath(file), "utf8")).toBe("[1]"); }
    const fresh = fileIn("fresh.db");
    openStore(fresh).close();
    writeSidecar(fresh, JSON.stringify({ [PI]: "pi" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    openStore(fresh).close();
    expect(existsSync(piSidecarPath(fresh))).toBe(true);
    expect(String(warn.mock.calls.at(-1)?.[0])).toMatch(/from before this database was made\. Nothing was changed/);
  });

  test("a crash between the commit and the removal is safe: the next open removes the file and never applies it again", () => {
    const file = v195File();
    const raw = new DatabaseSync(file);
    seed(raw);
    raw.close();
    const sidecar = JSON.stringify({ [PI]: "pi" });
    writeSidecar(file, sidecar);
    openStore(file).close();
    expect(providerOf(file, PI)).toBe("pi");
    // The state a crash right after the commit leaves: v196 committed, the file still there. Then the person switches
    // that chat to Gemini.
    writeSidecar(file, sidecar);
    const db = new DatabaseSync(file);
    db.prepare("UPDATE direct_chat_thread SET provider = 'gemini' WHERE id = ?").run(PI);
    db.close();
    const steps: string[] = [];
    openStore(file, { migrationStep: step => steps.push(step) }).close();
    expect(steps).toEqual([]);
    expect(existsSync(piSidecarPath(file))).toBe(false);
    expect(providerOf(file, PI)).toBe("gemini");
  });
});
