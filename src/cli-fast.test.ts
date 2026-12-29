import { describe, test, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { quickAnswer } from "./cli-fast.js";
import { HELP } from "./cli.js";
import { PACKAGE_VERSION } from "./version.js";

const BIN = resolve("dist/bin.js");
const DIST = `${pathToFileURL(resolve("dist")).href}/`;
const VERSION = (JSON.parse(readFileSync(resolve("package.json"), "utf8")) as { version: string }).version;
const CONNECTOR_SDKS = /\/node_modules\/(discord\.js|@slack\/socket-mode|imapflow|mailparser|nodemailer)\//;

const services = [
  "serve.js", "server/route-table.js", "workspace-ssr.js", "server/engine-api.js", "engine-service.js",
  "backup.js", "live-backup.js", "companion/service.js", "lead-cli.js", "contracts/lead-tools.js",
  "telegram.js", "slack.js", "teams.js", "discord.js", "mcp.js", "mcp-oauth.js",
];
let scratch: string;
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "toolroll-cli-fast-"));
  // Records every module Node loads, so a test can say what a fast answer never opened.
  writeFileSync(join(scratch, "trace.mjs"), [
    'import { registerHooks, syncBuiltinESMExports } from "node:module";',
    'import { appendFileSync } from "node:fs";',
    'import child from "node:child_process";',
    'for (const key of ["spawnSync", "execFileSync"]) {',
    '  const original = child[key];',
    '  child[key] = (file, ...rest) => { appendFileSync(process.env.TRACE_FILE, "spawn:" + file + "\\n"); return original(file, ...rest); };',
    '}',
    'syncBuiltinESMExports();',
    'registerHooks({ load(url, context, next) { appendFileSync(process.env.TRACE_FILE, url + "\\n"); return next(url, context); } });',
  ].join("\n"));
  // Stands in for an older Node or for Bun, before the bin's own checks read process.versions.
  writeFileSync(join(scratch, "runtime.mjs"),
    'Object.defineProperty(process, "versions", { value: { ...process.versions, ...JSON.parse(process.env.FAKE_VERSIONS) } });\n');
  // Stands in for a SQLite built without FTS5: node:sqlite resolves to a module whose fts5 tables fail as such a build's do.
  writeFileSync(join(scratch, "no-fts5-sqlite.mjs"), [
    'import { createRequire } from "node:module";',
    'const real = createRequire(import.meta.url)("node:sqlite");',
    'export class DatabaseSync extends real.DatabaseSync {',
    '  exec(sql) { if (/USING\\s+fts5/i.test(sql)) throw new Error("no such module: fts5"); return super.exec(sql); }',
    '}',
    'export const StatementSync = real.StatementSync;',
  ].join("\n"));
  writeFileSync(join(scratch, "no-fts5.mjs"), [
    'import { registerHooks } from "node:module";',
    'import { pathToFileURL } from "node:url";',
    `const fake = pathToFileURL(${JSON.stringify(join(scratch, "no-fts5-sqlite.mjs"))}).href;`,
    'registerHooks({ resolve(specifier, context, next) { return specifier === "node:sqlite" && !context.parentURL?.startsWith(fake) ? { url: fake, shortCircuit: true } : next(specifier, context); } });',
  ].join("\n"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** One run of the built bin: its output, and every module it loaded (ours relative to dist/). */
type Run = { status: number | null; stdout: string; stderr: string; ours: string[]; all: string[] };

/** bin.ts's how-to for this platform (#383's words, as install.sh says them). */
const INSTALL_NODE = (process.platform === "linux"
  ? "Install it from https://nodejs.org/en/download (choose nvm: `nvm install 22`), or from NodeSource (https://github.com/nodesource/distributions); `apt install nodejs` is usually too old."
  : "Install it from https://nodejs.org/en/download" + (process.platform === "darwin" ? ", or with `brew install node`." : ".")) + "\n";

/** `noFts5`: node:sqlite stands in for a SQLite built without FTS5 (its CREATE VIRTUAL TABLE … USING fts5 fails). */
function runBin(args: readonly string[], versions?: Record<string, string>, noFts5 = false, entry = BIN): Run {
  const trace = join(scratch, `trace-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(trace, "");
  const preloads = ["--import", join(scratch, "trace.mjs"), ...(versions ? ["--import", join(scratch, "runtime.mjs")] : []), ...(noFts5 ? ["--import", join(scratch, "no-fts5.mjs")] : [])];
  const result = spawnSync(process.execPath, [...preloads, entry, ...args], {
    encoding: "utf8",
    env: { ...process.env, TRACE_FILE: trace, FAKE_VERSIONS: JSON.stringify(versions ?? {}) },
  });
  const all = readFileSync(trace, "utf8").split("\n").filter(Boolean);
  const ours = all.filter(url => url.startsWith(DIST)).map(url => url.slice(DIST.length)).sort();
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, ours, all };
}

describe("quickAnswer", () => {
  test("answers the version for --version and -v in first place, whatever follows", () => {
    expect(PACKAGE_VERSION).toBe(VERSION);
    expect(quickAnswer(["--version"])).toBe(VERSION);
    expect(quickAnswer(["-v"])).toBe(VERSION);
    expect(quickAnswer(["--version", "--json"])).toBe(VERSION);
  });

  test("leaves everything else to the CLI", () => {
    for (const argv of [[], ["--help", "--json"], ["task", "--help"], ["status"], ["help", "me"], ["x", "--version"], ["-o", "out.json", "--help"]]) {
      expect(quickAnswer(argv)).toBeNull();
    }
  });

});

describe("the bin's fast path", () => {
  test("--version and help print, exit 0 and never load the CLI or a command family", () => {
    for (const [args, expected] of [[["--version"], VERSION], [["-v"], VERSION], [["--help"], HELP], [["-h"], HELP], [["help"], HELP]] as const) {
      const run = runBin(args);
      expect(run.status).toBe(0);
      expect(run.stdout).toBe(`${expected}\n`);
      expect(run.stderr).toBe("");
      expect(run.ours).toEqual(["bin.js", "cli-fast.js", "cli-help.js", "scan.js", "version.js"]);
    }
  });

  test("the Node engine check still answers first, with exit 2", () => {
    // 22.13–22.15 bundle SQLite without FTS5 and 22.16–22.19's node:sqlite fails the store's writes: the floor is 22.20.
    for (const node of ["22.12.0", "22.15.1", "22.19.0"]) {
      const old = runBin(["--version"], { node });
      expect(old.status).toBe(2);
      expect(old.stdout).toBe("");
      expect(old.stderr).toBe(`Toolroll needs Node 22.20 or newer (this is ${node}): it uses node:sqlite.\n${INSTALL_NODE}`);
      expect(old.stderr).toMatch(/\nInstall it from https:\/\/nodejs\.org\/en\/download.*\n$/);
      expect(old.ours).toEqual(["bin.js"]);
    }

    const bun = runBin(["--help"], { bun: "1.2.0" });
    expect(bun.status).toBe(2);
    expect(bun.stdout).toBe("");
    expect(bun.stderr).toContain("Bun's runtime has no node:sqlite");
    expect(bun.ours).toEqual(["bin.js"]);
  });

  test("a Node whose SQLite has no FTS5 stops on the way into the CLI, with the same how-to; --version still answers", () => {
    const fake = { sqlite: "3.49.1" };
    const missing = runBin(["status"], fake, true);
    expect(missing.status).toBe(2);
    expect(missing.stdout).toBe("");
    expect(missing.stderr).toBe(`Toolroll needs a Node whose SQLite has full-text search (FTS5); this Node (${process.versions.node}, SQLite 3.49.1) doesn't.\n${INSTALL_NODE}`);
    expect(missing.ours).not.toContain("cli.js");
    // The fast answers never load SQLite, so they still answer on that Node.
    const version = runBin(["--version"], fake, true);
    expect(version.status).toBe(0);
    expect(version.stdout).toBe(`${VERSION}\n`);
    // A Node whose SQLite has it goes on into the CLI, its experimental notice still quiet.
    const ok = runBin(["--nope"]);
    expect(ok.ours).toContain("cli.js");
    expect(ok.stderr).not.toContain("ExperimentalWarning");
  });

  test.each(["task list", "status"])("%s on an empty queue needs neither background services nor terminal and host probes", command => {
    const run = runBin([...command.split(" "), "--db", join(scratch, "empty.db"), "--json"]);
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ ok: true, command, ...(command === "task list" ? { tasks: [] } : {}) });
    expect.soft(run.ours.filter(file => services.includes(file))).toEqual([]);
    expect(run.all.filter(line => /^spawn:\/(bin\/ps|usr\/sbin\/ioreg|usr\/bin\/plutil)$/.test(line))).toEqual([]);
  });

  // Help returns before the database opens. Even then the runtime must already be in memory:
  // an update may replace dist before a loop's first pass or a worker's first message.
  // `spend` stands for every command that isn't known to be quick.
  test.each(["watch", "up", "serve", "mcp", "chat", "bridge", "task wait", "task log --follow", "spend"])("%s loads its services before dispatch", command => {
    const run = runBin([...command.split(" "), "--help"]);
    expect(services.filter(file => !run.ours.includes(file))).toEqual([]);
  });

  test.each(["dispatch-worker-thread", "housekeeper-thread"])("%s loads its services before accepting work", entry => {
    const run = runBin([], undefined, false, resolve("dist", entry + ".js"));
    expect(run.stderr).toContain("never on its own");
    expect(services.filter(file => !run.ours.includes(file))).toEqual([]);
  });

  // Its start counts against a check's three seconds, so it never loads the whole Store (537 files).
  test("the status worker loads all it needs before accepting work, and never the whole Store", () => {
    const run = runBin([], undefined, false, resolve("dist/status-worker-child.js"));
    expect(run.status).toBe(0);
    expect(run.ours).toEqual(expect.arrayContaining(["status-probe.js", "exclusion-records.js", "repos.js", "sign-in-facts.js", "agent-pty-worker.js", "pty-spawn.js"]));
    expect(run.ours).not.toContain("store.js");
    expect(run.ours.length).toBeLessThan(40);
  });

  test("anything else still runs the CLI: usage errors exit 2, envelopes are unchanged", () => {
    const bad = runBin(["--nope"]);
    expect(bad.status).toBe(2);
    expect(bad.stdout).toBe("unknown option --nope — try `toolroll --help`\n");
    expect(bad.ours).toContain("cli.js");

    const contract = runBin(["contract", "--json"]);
    expect(contract.status).toBe(0);
    expect(JSON.parse(contract.stdout)).toMatchObject({ ok: true, command: "contract" });
    // contract is not a queue command: the queue's module graph and the connector SDKs stay unloaded.
    expect(contract.ours).not.toContain("operate.js");
    expect(contract.all.filter(url => CONNECTOR_SDKS.test(url))).toEqual([]);
  });
});
