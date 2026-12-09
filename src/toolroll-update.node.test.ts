/**
 * `toolroll update` and the Node the background service runs: when a service runs a Node whose SQLite lacks the
 * WAL-reset fix (engine-sqlite-floor.ts), an update warns once (listing candidate Nodes without executing them) and
 * proceeds normally; `--node <path>` still validates strictly and moves the service to a patched Node in the same switch.
 * Nodes are stand-in answers and every file lives in a temporary folder: nothing reaches this Mac's launchd.
 */
import { expect, test } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pointUnitNode, unitNode, type UpdateSystem } from "./toolroll-update.js";
import { launchdPlist } from "./daemon.js";
import { runUpdateCommand } from "./toolroll-update-cli.js";
import type { NodeRuntime } from "./engine-sqlite-floor.js";
import { fixture, provenance } from "../test/toolroll-update-kit.js";

const OLD = "/nodes/v22.22.0/bin/node";
const NEW = "/nodes/v24.21.0/bin/node";
const RUNTIMES: Record<string, NodeRuntime> = {
  [OLD]: { path: OLD, version: "22.22.0", sqlite: "3.50.4", arch: "arm64" },
  [NEW]: { path: NEW, version: "24.21.0", sqlite: "3.53.4", arch: "arm64" },
  "/nodes/x64/bin/node": { path: "/nodes/x64/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: "x64" },
};
const nodeSeams: Pick<UpdateSystem, "nodeRuntime" | "nodeCandidates"> = {
  nodeRuntime: path => RUNTIMES[path] ?? { problem: `${path} doesn't exist or can't be run` },
  nodeCandidates: () => [OLD, NEW],
};

/** The fixture's service, as daemon.ts writes it: the launcher Node, the controller, the Node it hands the CLI. */
function serviceText(dist: string, node = OLD): string {
  return launchdPlist({ label: "com.toolroll.browser", command: [node, `${dist}/controller-service.js`, node, `${dist}/cli.js`, "up", "--db", "/state/orders.db"],
    workingDirectory: "/", pathEnv: `${node.slice(0, -"/node".length)}:/usr/bin:/bin`, logPath: "/tmp/service.log" });
}

/** The fixture with a release that ships the engine (engine-sqlite-floor.js) and a service on `node`. */
function engineFixture(node = OLD) {
  const f = fixture();
  writeFileSync(f.unit, serviceText(f.oldDist, node));
  const rehearsedWith: (string | undefined)[] = [];
  const install = f.system.install;
  const system: UpdateSystem = {
    ...f.system, ...nodeSeams,
    install: async (runtime, release) => { const dist = await install(runtime, release); writeFileSync(join(dist, "engine-sqlite-floor.js"), "// floor"); return dist; },
    rehearse: async (dist, copy, with_) => { rehearsedWith.push(with_); await f.system.rehearse(dist, copy); },
  };
  const unitBefore = readFileSync(f.unit, "utf8");
  return { f, system, rehearsedWith, unitBefore };
}

test("a service Node whose SQLite lacks the WAL-reset fix warns with candidate Nodes and proceeds with the update", async () => {
  for (const when of ["now", "when-idle"] as const) {
    const { f, system } = engineFixture();
    try {
      const outcome = await f.start(system, when);
      expect(outcome.ok).toBe(true);
      expect(outcome.phase).toBe("complete");
      expect(outcome.warning).toContain("The background service runs Node 22.22.0 (/nodes/v22.22.0/bin/node). Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database when several Toolroll processes share it.");
      expect(outcome.warning).toContain("Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes.");
      expect(outcome.warning).toContain(`Node executables on this computer (not checked; \`<path> --version\` says which): ${NEW}.`);
      expect(outcome.journal!.backupPath).toBeTruthy();
    } finally { f.close(); }
  }
});

test("--node moves the service and the Node it hands the CLI to a patched Node in the same switch, PATH first", async () => {
  const { f, system, rehearsedWith } = engineFixture();
  try {
    const { startRuntimeUpdate } = await import("./toolroll-update.js");
    // Explicit --node with an unpatched Node is still refused before anything changes.
    const refused = await startRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now", node: OLD }, system);
    expect(refused.phase).toBe("refused");
    expect(refused.message).toContain("--node:");
    expect(refused.message).toContain("has the WAL-reset bug");
    f.calls.length = 0;

    const done = await startRuntimeUpdate({ stateDir: f.stateDir, databaseFile: f.databaseFile, current: f.current, actor: "ada", version: "0.7.0", when: "now", node: NEW }, system);
    expect(done.phase).toBe("complete");
    expect(done.warning).toBeUndefined();
    const text = readFileSync(f.unit, "utf8");
    expect(text).toBe(pointUnitNode(serviceText(f.oldDist).replaceAll(f.oldDist, done.journal!.to.dist), NEW));
    expect(unitNode(text)).toBe(NEW);
    expect(text).not.toContain(OLD);
    expect(text).toMatch(/<key>PATH<\/key>\s*<string>\/nodes\/v24\.21\.0\/bin:\/nodes\/v22\.22\.0\/bin:\/usr\/bin:\/bin<\/string>/);
    expect(rehearsedWith).toEqual([NEW]);
    expect(done.journal!.node).toBe(NEW);
  } finally { f.close(); }
});

test("a release without the engine, and a service already on a patched Node, update without warning", async () => {
  const patched = engineFixture(NEW);
  try {
    const outcome = await patched.f.start(patched.system);
    expect(outcome.phase).toBe("complete");
    expect(outcome.warning).toBeUndefined();
    expect(patched.rehearsedWith).toEqual([NEW]);
  } finally { patched.f.close(); }
  const old = engineFixture();
  try {
    const outcome = await old.f.start({ ...old.system, install: old.f.system.install });
    expect(outcome.phase).toBe("complete");
    expect(outcome.warning).toBeUndefined();
  } finally { old.f.close(); }
});

test("pointUnitNode changes only the Node a plist or a systemd unit runs, and puts its folder first on PATH", () => {
  const plist = serviceText("/rt/dist");
  expect(unitNode(plist)).toBe(OLD);
  const moved = pointUnitNode(plist, NEW);
  expect(moved.match(/\/nodes\/v24\.21\.0\/bin\/node/g)?.length).toBe(2);
  expect(moved.replaceAll(NEW, OLD).replace("/nodes/v24.21.0/bin:", "")).toBe(plist);
  expect(pointUnitNode(moved, NEW)).toBe(moved);
  const unit = `[Service]\nEnvironment=PATH=/nodes/v22.22.0/bin:/usr/bin\nExecStart=${OLD} /rt/dist/controller-service.js ${OLD} /rt/dist/cli.js up --db "/state with space/orders.db"\nRestart=always\n`;
  expect(unitNode(unit)).toBe(OLD);
  expect(pointUnitNode(unit, NEW)).toBe(`[Service]\nEnvironment=PATH=/nodes/v24.21.0/bin:/nodes/v22.22.0/bin:/usr/bin\nExecStart=${NEW} /rt/dist/controller-service.js ${NEW} /rt/dist/cli.js up --db "/state with space/orders.db"\nRestart=always\n`);
  // A desktop app's own runtime, or a first argument that isn't a node executable, is never touched.
  const desktop = launchdPlist({ label: "x", command: ["/Apps/Toolroll.app/Contents/Resources/runtime/toolroll-host", "serve"], workingDirectory: "/", pathEnv: "/usr/bin", logPath: "/tmp/x.log" });
  expect(unitNode(desktop)).toBeNull();
  expect(pointUnitNode(desktop, NEW)).toBe(desktop);
});

test("the CLI warns once at preview and proceeds, validates --node strictly, and moves to a patched Node", async () => {
  const { f, system } = engineFixture();
  try {
    let using = system;
    const run = async (...args: string[]) => {
      const lines: string[] = [];
      const code = await runUpdateCommand(args, line => lines.push(line), { system: using, current: f.current, method: { kind: "npm" } as never, latest: async () => ({ version: "0.7.0" }), databaseFile: f.databaseFile });
      return { code, text: lines.join("\n") };
    };
    const preview = await run();
    expect(preview.code).toBe(0);
    expect(preview.text).toContain("Warning: The background service runs Node 22.22.0 (/nodes/v22.22.0/bin/node). Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database");
    expect(preview.text).toContain("then run: toolroll update --node <path> --yes.");
    expect(preview.text).toContain("Add --yes to update.");
    const versionPreview = await run("--version", "0.7.0");
    expect(versionPreview.code).toBe(0);
    expect(versionPreview.text).toContain("toolroll update --version 0.7.0 --node <path> --yes");
    expect(await run("--node")).toMatchObject({ code: 2, text: "--node takes the path to a node executable." });
    expect((await run("--node", "/nowhere/node")).text).toBe("--node: /nowhere/node doesn't exist or can't be run. Nothing was changed.");
    expect((await run("--node", "/nodes/x64/bin/node")).text).toContain("is built for x64, but the service runs on arm64");
    const unpatched = await run("--node", OLD);
    expect(unpatched.code).toBe(1);
    expect(unpatched.text).toContain("whose SQLite 3.50.4 has the WAL-reset bug");
    const ok = await run("--node", NEW);
    expect(ok.code).toBe(0);
    expect(ok.text).toContain(`The background service moves from ${OLD} to ${NEW}.`);
    expect(ok.text).not.toContain("Warning:");
    expect(f.calls).toEqual([]);
    // On the release the service already runs, --node alone realigns it onto the patched Node (verified, switched).
    const same = await run("--version", "0.6.0", "--node", NEW);
    expect(same).toMatchObject({ code: 0, text: `The background service runs on ${OLD}; this moves it to ${NEW}.\nAdd --yes to bring them together: Toolroll 0.6.0 is downloaded again and verified as an update is, carrying running agents over without pausing work, the database is backed up and rehearsed, and the service and the toolroll command are pointed at it.` });
    using = { ...system, attestations: async () => provenance({ version: "0.6.0" }) };
    const moved = await run("--version", "0.6.0", "--node", NEW, "--yes");
    expect(moved).toMatchObject({ code: 0, text: expect.stringContaining("Toolroll 0.6.0 is running.") });
    expect(unitNode(readFileSync(f.unit, "utf8"))).toBe(NEW);
  } finally { f.close(); }
});

test("the CLI update with --yes on an unpatched service Node warns once and completes", async () => {
  const { f, system } = engineFixture();
  try {
    const lines: string[] = [];
    const code = await runUpdateCommand(["--yes"], line => lines.push(line), {
      system,
      current: f.current,
      method: { kind: "npm" } as never,
      latest: async () => ({ version: "0.7.0" }),
      databaseFile: f.databaseFile,
    });
    expect(code, lines.join("\n")).toBe(0);
    expect(lines.filter(line => line.startsWith("Warning:"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("Toolroll 0.7.0 is running.");
  } finally { f.close(); }
});

test("a Node installed under another name (node24) is found by what it runs, and a later --node replaces it", () => {
  const named = serviceText("/rt/dist", "/opt/node24/bin/node24");
  expect(unitNode(named)).toBe("/opt/node24/bin/node24");
  const moved = pointUnitNode(named, NEW);
  expect(unitNode(moved)).toBe(NEW);
  expect(moved).not.toContain("/opt/node24/bin/node24<");
});

test("a watch-only install takes --node too: its watch definitions move", async () => {
  const { f, system } = engineFixture();
  try {
    const watch = join(f.root, "com.toolroll.watch.repo.plist");
    writeFileSync(watch, readFileSync(f.unit, "utf8"));
    writeFileSync(f.unit, "");
    const watchOnly: UpdateSystem = { ...system, serviceUnit: () => null, watchUnits: () => [watch], serviceLoaded: async () => false,
      attestations: async () => provenance({ version: "0.6.0" }) };
    const lines: string[] = [];
    const code = await runUpdateCommand(["--version", "0.6.0", "--node", NEW, "--yes"], line => lines.push(line),
      { system: watchOnly, current: f.current, method: { kind: "npm" } as never, latest: async () => ({ version: "0.6.0" }), databaseFile: f.databaseFile });
    expect({ code, text: lines.join("\n") }).toMatchObject({ code: 0 });
    expect(unitNode(readFileSync(watch, "utf8"))).toBe(NEW);
  } finally { f.close(); }
});

test("the rehearsal skips the engine's derived rows but not their shape", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { historySnapshot, changedHistory } = await import("./toolroll-update.js");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE task (id TEXT PRIMARY KEY, title TEXT); CREATE TABLE engine_dirty (seq INTEGER PRIMARY KEY, kind TEXT, key_id TEXT);");
    db.exec("INSERT INTO engine_dirty (kind, key_id) VALUES ('task', '1')");
    const before = historySnapshot(db as never);
    db.exec("DELETE FROM engine_dirty; INSERT INTO engine_dirty (kind, key_id) VALUES ('gate', 'g'), ('gate', 'h')");
    expect(changedHistory(db as never, before)).toEqual([]);
    db.exec("ALTER TABLE engine_dirty DROP COLUMN key_id");
    expect(changedHistory(db as never, before)).toEqual(["engine_dirty"]);
    db.exec("DROP TABLE engine_dirty");
    expect(changedHistory(db as never, before)).toEqual(["engine_dirty"]);
  } finally { db.close(); }
});
