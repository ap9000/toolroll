/**
 * Unpatched Node SQLite warns once per start (node-floor-entry.ts, operate.ts `up`/`watch`/`status`, serve.ts console
 * banner) and proceeds normally instead of refusing or restoring an older release. Every file lives in a temp folder.
 */
import { afterEach, expect, test } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetNodeSqliteWarningForTests } from "./engine-sqlite-floor.js";
import { nodeFloorEntry, type NodeFloorSeams } from "./node-floor-entry.js";
import { EXIT, runOperate } from "./operate.js";
import { register } from "./runner.js";
import { addApprover } from "./scope.js";
import { openStore, SCHEMA_VERSION } from "./store.js";
import { v203Schema } from "../test/schema-history.js";

const dirs: string[] = [];
afterEach(() => {
  resetNodeSqliteWarningForTests();
  for (const one of dirs.splice(0)) rmSync(one, { recursive: true, force: true });
});
const scratch = () => { const dir = realpathSync(mkdtempSync(join(tmpdir(), "tr-floor-entry-"))); dirs.push(dir); return dir; };

const OLD = { path: "/nodes/v22.22.0/bin/node", version: "22.22.0", arch: "arm64" };

function seams(over: Partial<NodeFloorSeams> = {}) {
  const dir = scratch();
  const lines: string[] = [];
  const s: NodeFloorSeams = {
    sqlite: "3.50.4",
    node: OLD,
    home: dir,
    candidates: () => ["/nodes/v24.21.0/bin/node"],
    write: line => lines.push(line),
    ...over,
  };
  return { dir, lines, seams: s };
}

test("patched Node is quiet; update, doctor, status, help and --version stay quiet at the process door", () => {
  const w = seams();
  expect(nodeFloorEntry(["up"], { ...w.seams, sqlite: "3.53.4" })).toBeNull();
  for (const argv of [
    ["update", "--node", "/nodes/v24.21.0/bin/node"],
    ["doctor"],
    ["status"],
    ["help"],
    ["--version"],
    ["up", "--help"],
  ]) {
    expect(nodeFloorEntry(argv, w.seams), argv.join(" ")).toBeNull();
  }
  expect(w.lines).toEqual([]);
});

test("unpatched Node warns once per start with plain wording and candidate Nodes listed without executing them", () => {
  const home = scratch();
  const ran = join(home, "ran");
  const candidate = join(home, ".nvm", "versions", "node", "v24.21.0", "bin", "node");
  mkdirSync(join(candidate, ".."), { recursive: true });
  writeFileSync(candidate, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`);
  chmodSync(candidate, 0o755);

  const lines: string[] = [];
  const first = nodeFloorEntry(["up"], { sqlite: "3.50.4", node: OLD, home, candidates: () => [candidate], write: line => lines.push(line) });
  expect(first).not.toBeNull();
  expect(lines).toEqual([
    `Warning: Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database when several Toolroll processes share it. Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes. Node executables on this computer (not checked; \`<path> --version\` says which): ${candidate}.`,
  ]);
  expect(existsSync(ran)).toBe(false);

  // Second start check in the same process stays silent (once per start).
  expect(nodeFloorEntry(["task", "list"], { sqlite: "3.50.4", node: OLD, home, candidates: () => [candidate], write: line => lines.push(line) })).toBeNull();
  expect(lines).toHaveLength(1);
});

test("watch and status on unpatched SQLite warn and proceed normally; patched SQLite produces no warning", async () => {
  const dir = scratch();
  const repo = join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repo });
  const file = join(dir, "orders.db");
  const raw = new DatabaseSync(file);
  try {
    raw.exec(v203Schema());
    raw.prepare("INSERT INTO schema_version (version) VALUES (203)").run();
    raw.prepare("INSERT INTO workspace_identity (singleton, workspace_id, recovery_generation, created_at) VALUES (1, ?, ?, '2026-12-07T00:00:00.000Z')")
      .run(randomUUID(), randomBytes(16).toString("hex"));
  } finally { raw.close(); }

  // `watch` warns once and opens/migrates the v203 database normally instead of refusing on SQLite.
  const firstWarnings: string[] = [];
  const firstLines: string[] = [];
  await runOperate(
    "watch",
    ["--db", file, "--json", "--runner", "r", "--token", "t", "--repo", repo],
    line => firstLines.push(line),
    { nodeSqlite: "3.50.4", onNodeSqliteWarning: line => firstWarnings.push(line), shouldStop: () => true },
  );
  expect(firstWarnings).toHaveLength(1);
  expect(firstWarnings[0]).toContain("Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database");
  expect(firstLines.join("\n")).not.toContain("WAL-reset");
  const after = new DatabaseSync(file, { readOnly: true });
  try { expect(after.prepare("SELECT version FROM schema_version").get()).toEqual({ version: SCHEMA_VERSION }); } finally { after.close(); }

  // With a registered runner, `watch` on unpatched SQLite warns once and starts/stops cleanly (EXIT.ok).
  const store = openStore(file);
  const { token } = register(store, { name: "r", host: "test", repos: [repo], now: new Date("2026-12-08T12:00:00.000Z") });
  store.close();
  const watchWarnings: string[] = [];
  const watchLines: string[] = [];
  const watchCode = await runOperate(
    "watch",
    ["--db", file, "--json", "--runner", "r", "--token", token, "--repo", repo],
    line => watchLines.push(line),
    { nodeSqlite: "3.50.4", onNodeSqliteWarning: line => watchWarnings.push(line), shouldStop: () => true },
  );
  expect(watchCode, watchLines.join("\n")).toBe(EXIT.ok);
  expect(watchWarnings).toHaveLength(1);
  expect(watchWarnings[0]).toContain("Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database");

  // Patched SQLite produces no warning on `watch`.
  const patchedWatchWarnings: string[] = [];
  expect(await runOperate(
    "watch",
    ["--db", file, "--json", "--runner", "r", "--token", token, "--repo", repo],
    () => {},
    { nodeSqlite: "3.53.4", onNodeSqliteWarning: line => patchedWatchWarnings.push(line), shouldStop: () => true },
  )).toBe(EXIT.ok);
  expect(patchedWatchWarnings).toEqual([]);

  // `status` (text and JSON) shows the warning on unpatched SQLite and omits it on patched SQLite.
  const statusText: string[] = [];
  expect(await runOperate("status", ["--db", file], line => statusText.push(line), { nodeSqlite: "3.50.4" })).toBe(EXIT.ok);
  expect(statusText.join("\n")).toContain("Warning: Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database");

  const statusJson: string[] = [];
  expect(await runOperate("status", ["--db", file, "--json"], line => statusJson.push(line), { nodeSqlite: "3.50.4" })).toBe(EXIT.ok);
  const parsedWarn = JSON.parse(statusJson[0]!) as { ok: boolean; nodeSqliteWarning?: string };
  expect(parsedWarn.ok).toBe(true);
  expect(parsedWarn.nodeSqliteWarning).toContain("Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database");

  const patchedText: string[] = [];
  expect(await runOperate("status", ["--db", file], line => patchedText.push(line), { nodeSqlite: "3.53.4" })).toBe(EXIT.ok);
  expect(patchedText.join("\n")).not.toContain("has a known bug that can rarely corrupt");

  const patchedJson: string[] = [];
  expect(await runOperate("status", ["--db", file, "--json"], line => patchedJson.push(line), { nodeSqlite: "3.53.4" })).toBe(EXIT.ok);
  expect((JSON.parse(patchedJson[0]!) as { nodeSqliteWarning?: string }).nodeSqliteWarning).toBeUndefined();
});

test("console serves the dismissible Node SQLite notice to operators when unpatched, omits it when patched", async () => {
  const dir = scratch();
  const T0 = new Date("2026-12-08T12:00:00.000Z");
  const { createDecisionServer } = await import("./serve.js");

  for (const [sqlite, expectNotice] of [["3.50.4", true], ["3.53.4", false]] as const) {
    const store = openStore(":memory:");
    const added = addApprover(store, "alex", T0);
    if (!added.ok) throw new Error("bootstrap failed");
    const server = createDecisionServer({
      store,
      evidenceRoot: dir,
      clock: () => T0,
      repo: "/repo/main",
      configDir: dir,
      nodeSqlite: sqlite,
      nodeCandidates: () => ["/nodes/v24.21.0/bin/node"],
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no address");
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const login = await fetch(`${base}/login`, { method: "POST", body: new URLSearchParams({ name: "alex", token: added.token }), redirect: "manual" });
      const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0]!;
      const ws = await (await fetch(`${base}/settings?format=workspace`, { headers: { cookie } })).json() as import("./browser-workspace.js").BrowserWorkspace;
      const html = await (await fetch(`${base}/settings`, { headers: { cookie } })).text();
      if (expectNotice) {
        expect(ws.nodeSqlite).toEqual({
          sqlite: "3.50.4",
          key: `${process.versions.node}:3.50.4`,
          message: expect.stringContaining("Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database"),
        });
        expect(ws.nodeSqlite!.message).toContain("/nodes/v24.21.0/bin/node");
        expect(html).toContain('data-node-sqlite="3.50.4"');
        expect(html).toContain("Dismiss the Node SQLite warning");
      } else {
        expect(ws.nodeSqlite).toBeUndefined();
        expect(html).not.toContain("data-node-sqlite=");
      }
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
      store.close();
    }
  }
});
