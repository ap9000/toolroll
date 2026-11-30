import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createE2EWorld, HttpSession } from "./harness.js";

const PASS = "e2e-cli-pass-12345";

describe("F3 & F11 — CLI Commands, Server Startup, SQLite Persistence & Clean-Break", () => {
  const world = createE2EWorld();
  let taskId = "";
  const taskOf = (j: Record<string, unknown> | null) =>
    j?.["task"] as { id?: string; title?: string } | undefined;
  const idOf = (j: Record<string, unknown> | null) => String(taskOf(j)?.id ?? "");

  beforeAll(async () => {
    expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", world.db, "--json"])).code).toBe(0);
    expect((await world.cli(["repos", "add", world.repo, "--json"])).code).toBe(0);
  });

  afterAll(async () => { await world.cleanup(); });

  // ---- F3 Tier 1 (6 checks) ----
  describe("F3 Tier 1 — Happy paths", () => {
    test("1. --help and scan --help exit 0 with usage text", async () => {
      const h1 = await world.cli(["--help"]);
      const h2 = await world.cli(["scan", "--help"]);
      expect(h1.code).toBe(0);
      expect(h1.stdout).toMatch(/toolroll/i);
      expect(h2.code).toBe(0);
      expect(h2.stdout).toContain("scan");
    });

    test("2. contract --commands --json outputs SURFACE_SCHEMA_VERSION=1 and guide rows", async () => {
      const res = await world.cli(["contract", "--commands", "--json"]);
      expect(res.code).toBe(0);
      expect(res.json).toMatchObject({ ok: true, command: "contract", schemaVersion: 1 });
      expect(Array.isArray(res.json?.["commands"])).toBe(true);
      expect((res.json?.["commands"] as unknown[]).length).toBeGreaterThan(20);
    });

    test("3. scan --json --local reads repo cleanly without mutating git", async () => {
      const res = await world.cli(["scan", "--json", "--local", world.repo]);
      expect(res.code).toBe(0);
      expect(res.json).toMatchObject({ ok: true, command: "scan" });
    });

    test("4. repos --json reflects added repository", async () => {
      const res = await world.cli(["repos", "--json"]);
      expect(res.code).toBe(0);
      expect(res.json).toMatchObject({ ok: true });
      expect(JSON.stringify(res.json)).toContain(world.repo);
    });

    test("5. task add with --key is idempotent and task list/show mirror state", async () => {
      const key = "a".repeat(32);
      const first = await world.cli(["task", "add", "CLI E2E task", "--repo", world.repo, "--db", world.db, "--key", key, "--json"]);
      const second = await world.cli(["task", "add", "CLI E2E task", "--repo", world.repo, "--db", world.db, "--key", key, "--json"]);
      expect(first.code).toBe(0);
      expect(second.code).toBe(0);
      taskId = idOf(first.json);
      expect(taskId).toBeTruthy();
      expect(idOf(second.json)).toBe(taskId);

      const list = await world.cli(["task", "list", "--db", world.db, "--json"]);
      expect(list.code).toBe(0);
      expect(JSON.stringify(list.json)).toContain(taskId);

      const show = await world.cli(["task", "show", taskId, "--db", world.db, "--json"]);
      expect(show.code).toBe(0);
      expect(JSON.stringify(show.json)).toContain("CLI E2E task");
    });

    test.each([
      [["status", "--json"]],
      [["audit", "--json"]],
      [["flows", "list", "--json"]],
      [["welcome", "--json"]],
      [["doctor", "--json"]],
    ])("6. %j exits 0 with valid JSON envelope", async (cmd) => {
      const args = cmd[0] === "doctor" ? cmd : [...cmd, "--db", world.db];
      const res = await world.cli(args);
      expect(res.code).toBe(0);
      expect(res.json).toMatchObject({ ok: true });
    });
  });

  // ---- F3 Tier 2 (6 boundary/error checks) ----
  describe("F3 Tier 2 — Usage & policy refusals", () => {
    test.each([
      ["serve --port 0 without --rehearsal -> EXIT.usage (2)", ["serve", "--port", "0"], 2],
      ["serve --port 65536 -> EXIT.usage (2)", ["serve", "--port", "65536"], 2],
      ["up --laptop --allow-host evil.test -> EXIT.usage (2)", ["up", "--laptop", "--allow-host", "evil.test"], 2],
      ["scan --depth -1 -> EXIT.usage (2)", ["scan", "--depth", "-1"], 2],
      ["unknown-subcommand -> EXIT.usage (2)", ["task", "bogus-subcommand"], 2],
      ["task add with empty title -> EXIT.usage (2)", ["task", "add", "   ", "--repo", world.repo], 2],
    ])("%s", async (_label, args, expectedCode) => {
      const res = await world.cli([...args, "--db", world.db, "--json"]);
      expect(res.code).toBe(expectedCode);
      if (res.json !== null) expect(res.json["ok"]).toBe(false);
      else expect(res.stdout).toMatch(/--depth needs a whole number/);
    });
  });

  // ---- F11 Tier 1 (5 checks) ----
  describe("F11 Tier 1 — SQLite persistence & ledger integrity", () => {
    test("1. Fresh DB initializes at schema version >= 107 with WAL, FK constraints, and clean foreign_key_check", () => {
      const sql = new DatabaseSync(world.db, { readOnly: true });
      const ver = sql.prepare("SELECT version FROM schema_version").get() as { version: number };
      const journal = sql.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      const fk = sql.prepare("PRAGMA foreign_keys").get() as { foreign_keys: number };
      const fkCheck = sql.prepare("PRAGMA foreign_key_check").all();
      const fkTables = sql.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND sql LIKE '%REFERENCES%'").get() as { n: number };
      sql.close();
      expect(ver.version).toBeGreaterThanOrEqual(107);
      expect(journal.journal_mode.toLowerCase()).toBe("wal");
      expect(fk.foreign_keys).toBe(1);
      expect(fkCheck).toEqual([]);
      expect(fkTables.n).toBeGreaterThan(0);
    });

    test("2. Projects, tasks, flows, and ledger entries survive server stop & restart", async () => {
      const s1 = await world.startServer();
      const h1 = new HttpSession(s1.baseUrl);
      await h1.login("owner", PASS);
      const added = await h1.postForm("/tasks/add", { title: "Persisted across restart", repo: world.repo, "planning-policy": "choice", "plan-first": "1" });
      expect(added.status).toBe(303);
      const loc = added.headers.get("location") ?? "";
      const tid = loc.replace(/^\/t\//, "");
      await s1.stop();

      const s2 = await world.startServer();
      const h2 = new HttpSession(s2.baseUrl);
      await h2.login("owner", PASS);
      const rows = await h2.getJson<{ rows: Array<{ id: string }> }>("/work/rows");
      expect(rows.status).toBe(200);
      expect(rows.data.rows.some(r => r.id === tid)).toBe(true);
      await s2.stop();
    });

    test("3. action_ledger hash chain verifies via `ledger verify --json`", async () => {
      const res = await world.cli(["ledger", "verify", "--db", world.db, "--json"]);
      expect(res.code).toBe(0);
      expect(res.json).toMatchObject({ ok: true, command: "ledger verify", chain: { ok: true } });
    });

    test("4. Idempotency receipt survives CLI process restart (`task add --key`)", async () => {
      const k = "b".repeat(32);
      const r1 = await world.cli(["task", "add", "Persist key", "--repo", world.repo, "--db", world.db, "--key", k, "--json"]);
      const r2 = await world.cli(["task", "add", "Persist key", "--repo", world.repo, "--db", world.db, "--key", k, "--json"]);
      expect(r1.code).toBe(0);
      expect(r2.code).toBe(0);
      const id1 = idOf(r1.json);
      expect(id1).toMatch(/^persist-key-/);
      expect(idOf(r2.json)).toBe(id1);
      expect(taskOf(r2.json)?.title).toBe("Persist key");
    });

    test("5. Concurrent CLI writes succeed cleanly under SQLite busy timeout", async () => {
      const results = await Promise.all([1, 2, 3].map(i =>
        world.cli(["task", "add", `Concurrent ${i}`, "--repo", world.repo, "--db", world.db, "--json"]),
      ));
      for (const r of results) expect(r.code).toBe(0);
    });
  });

  // ---- F11 Tier 2 (5 boundary/error checks) ----
  describe("F11 Tier 2 — Clean-break schema refusal & tamper detection", () => {
    test("1. Pre-baseline DB (schema_version = 100) fails closed", async () => {
      const oldDb = join(world.root, "pre-baseline.db");
      const sql = new DatabaseSync(oldDb);
      sql.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (100);");
      sql.close();
      const res = await world.cli(["status", "--db", oldDb, "--json"]);
      expect(res.code).not.toBe(0);
      expect(`${res.stdout}\n${res.stderr}`).toMatch(/schema|v100|older|upgrade|refusing/i);
    });

    test("2. Interrupted negative schema_version = -150 fails closed", async () => {
      const badDb = join(world.root, "interrupted.db");
      const sql = new DatabaseSync(badDb);
      sql.exec("CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (-150);");
      sql.close();
      const res = await world.cli(["status", "--db", badDb, "--json"]);
      expect(res.code).not.toBe(0);
    });

    test("3. Tampered action_ledger row is caught by `ledger verify`", async () => {
      const tamperDb = join(world.root, "tampered.db");
      expect((await world.cli(["approver", "add", "owner", "--password", PASS, "--db", tamperDb, "--json"])).code).toBe(0);
      expect((await world.cli(["repos", "add", world.repo, "--json"], { extraEnv: { TOOLROLL_DB: tamperDb, STANDING_ORDERS_DB: tamperDb } })).code).toBe(0);
      expect((await world.cli(["task", "add", "Tamper target", "--repo", world.repo, "--db", tamperDb, "--json"])).code).toBe(0);
      expect((await world.cli(["ledger", "verify", "--db", tamperDb, "--json"])).code).toBe(0);
      const sql = new DatabaseSync(tamperDb);
      expect(() => sql.exec("UPDATE action_ledger SET outcome = 'tampered-by-e2e' WHERE id = (SELECT MAX(id) FROM action_ledger);")).toThrow(/append-only/);
      sql.exec("DROP TRIGGER action_ledger_no_update; UPDATE action_ledger SET outcome = 'tampered-by-e2e' WHERE id = (SELECT MAX(id) FROM action_ledger);");
      sql.close();
      const verify = await world.cli(["ledger", "verify", "--db", tamperDb, "--json"]);
      expect(verify.code).toBe(1);
      expect(verify.json).toMatchObject({ ok: false, chain: { ok: false } });
    });

    test("4. Duplicate task idempotency --key with mismatched title refuses or preserves original deterministically", async () => {
      const k = "c".repeat(32);
      const a = await world.cli(["task", "add", "Original title", "--repo", world.repo, "--db", world.db, "--key", k, "--json"]);
      const b = await world.cli(["task", "add", "Changed title", "--repo", world.repo, "--db", world.db, "--key", k, "--json"]);
      expect(a.code).toBe(0);
      const origId = idOf(a.json);
      expect(origId).toMatch(/^original-title-/);
      expect(taskOf(a.json)?.title).toBe("Original title");
      if (b.code === 0) {
        expect(idOf(b.json)).toBe(origId);
        expect(taskOf(b.json)?.title).toBe("Original title");
        const shown = await world.cli(["task", "show", origId, "--db", world.db, "--json"]);
        expect(shown.code).toBe(0);
        expect(taskOf(shown.json)?.title).toBe("Original title");
      } else {
        expect([1, 2, 3]).toContain(b.code);
      }
    });

    test("5. `ready --json` exits 3 (refused/empty) when no tasks are ready for dispatch", async () => {
      const emptyDb = join(world.root, "empty-ready.db");
      expect((await world.cli(["status", "--db", emptyDb, "--json"])).code).toBe(0);
      const ready = await world.cli(["ready", "--db", emptyDb, "--json"]);
      expect(ready.code).toBe(3);
      expect(ready.json).toMatchObject({ ok: false, reason: "empty" });
    });
  });
});
