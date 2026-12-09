/** The Node SQLite check's helpers: what a person-named Node says it is, candidate Node paths listed (never run),
 * the plain once-per-start warning for unpatched SQLite, and the refusal when `--node <path>` explicitly names an
 * unpatched Node. Nothing outside a temporary folder is read or executed. */
import { afterEach, expect, test } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isPatchedNodeSqlite,
  nodeCandidates,
  nodeSqliteWarning,
  nodeSwitchRefusal,
  readNodeRuntime,
  resetNodeSqliteWarningForTests,
  warnUnpatchedNodeSqliteOnce,
  type NodeRuntime,
} from "./engine-sqlite-floor.js";

const dirs: string[] = [];
afterEach(() => {
  resetNodeSqliteWarningForTests();
  for (const one of dirs.splice(0)) rmSync(one, { recursive: true, force: true });
});
const scratch = () => { const dir = mkdtempSync(join(tmpdir(), "tr-node-floor-")); dirs.push(dir); return dir; };
const executable = (path: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "#!/bin/sh\n"); chmodSync(path, 0o755); return path; };

test("a Node answers its version, SQLite and architecture; anything else is a problem in words", () => {
  const own = readNodeRuntime(process.execPath);
  expect(own).toEqual({ path: process.execPath, version: process.versions.node, sqlite: process.versions.sqlite, arch: process.arch });
  const dir = scratch();
  expect(readNodeRuntime("node")).toMatchObject({ problem: expect.stringMatching(/not an absolute path/) });
  expect(readNodeRuntime(join(dir, "missing"))).toMatchObject({ problem: expect.stringMatching(/doesn't exist/) });
  expect(readNodeRuntime(dir)).toMatchObject({ problem: expect.stringMatching(/not a file/) });
  const fake = executable(join(dir, "node"));
  expect(readNodeRuntime(fake, () => ({ status: 1, stdout: "" }))).toMatchObject({ problem: expect.stringMatching(/didn't run as Node/) });
  expect(readNodeRuntime(fake, () => ({ status: 0, stdout: "hello" }))).toMatchObject({ problem: expect.stringMatching(/didn't answer as Node/) });
  expect(readNodeRuntime(fake, () => ({ status: 0, stdout: JSON.stringify({ v: "24.21.0", s: "3.53.4", a: "arm64" }) })))
    .toEqual({ path: fake, version: "24.21.0", sqlite: "3.53.4", arch: "arm64" });
});

test("Node paths here are listed, never run: a planted `node` in nvm's folder is not executed", () => {
  const home = scratch();
  const ran = join(home, "ran");
  const nvm = (v: string) => join(home, ".nvm", "versions", "node", `v${v}`, "bin", "node");
  // A stand-in that would leave a file behind if anything ran it.
  for (const path of [nvm("24.21.0"), nvm("26.9.0")]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`); chmodSync(path, 0o755); }
  const found = nodeCandidates(home, undefined, path => path.startsWith(home) && existsSync(path));
  expect(found).toEqual([nvm("24.21.0"), nvm("26.9.0")]);
  const warning = nodeSqliteWarning({ path: "/old/node", version: "22.22.0", sqlite: "3.50.4" }, found);
  expect(warning).toBe(
    `Your Node's SQLite 3.50.4 has a known bug that can rarely corrupt the database when several Toolroll processes share it. Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes. Node executables on this computer (not checked; \`<path> --version\` says which): ${nvm("24.21.0")}, ${nvm("26.9.0")}.`,
  );
  expect(existsSync(ran)).toBe(false);
});

test("warnUnpatchedNodeSqliteOnce warns once per process on unpatched SQLite and stays silent on patched SQLite", () => {
  const lines: string[] = [];
  expect(warnUnpatchedNodeSqliteOnce({ sqlite: "3.53.4", candidates: () => [], write: line => lines.push(line) })).toBeNull();
  expect(lines).toEqual([]);

  const first = warnUnpatchedNodeSqliteOnce({
    sqlite: "3.49.2",
    nodePath: "/usr/bin/node",
    candidates: () => ["/usr/bin/node", "/opt/node24/bin/node"],
    write: line => lines.push(line),
  });
  expect(first).toContain("Your Node's SQLite 3.49.2 has a known bug that can rarely corrupt the database when several Toolroll processes share it.");
  expect(first).toContain("Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes.");
  expect(first).toContain("/opt/node24/bin/node");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatch(/^Warning: Your Node's SQLite 3\.49\.2 /);

  // Second call in the same process stays quiet.
  expect(warnUnpatchedNodeSqliteOnce({ sqlite: "3.49.2", candidates: () => [], write: line => lines.push(line) })).toBeNull();
  expect(lines).toHaveLength(1);
});

test("patched versions return null warning; explicit --node refusal names the bug, patched releases, and candidates", () => {
  const old: NodeRuntime = { path: "/n/v22.22.0/bin/node", version: "22.22.0", sqlite: "3.50.4", arch: "arm64" };
  const patched: NodeRuntime = { path: "/n/v24.21.0/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: "arm64" };
  expect(isPatchedNodeSqlite(patched.sqlite)).toBe(true);
  expect(nodeSqliteWarning(patched, [old.path, patched.path])).toBeNull();

  const fix = (node: string) => `toolroll update --node ${node} --yes`;
  const refusal = nodeSwitchRefusal(old, [old.path, patched.path], fix);
  expect(refusal).toContain("/n/v22.22.0/bin/node runs Node 22.22.0, whose SQLite 3.50.4 has the WAL-reset bug");
  expect(refusal).toContain("Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes.");
  expect(refusal).toContain("Node executables on this computer (not checked; `<path> --version` says which): /n/v24.21.0/bin/node.");
});
