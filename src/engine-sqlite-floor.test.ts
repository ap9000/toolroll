/** The Node SQLite floor's helpers: what a Node says it is, which patched Nodes are already installed, and the words a
 * refusal uses. Each Node is a stand-in answer or this test's own Node; nothing outside a temporary folder is read. */
import { afterEach, expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPatchedNodeSqlite, nodeCandidates, nodeFloorWords, patchedNodesNearby, readNodeRuntime, type NodeRuntime } from "./engine-sqlite-floor.js";

const dirs: string[] = [];
afterEach(() => { for (const one of dirs.splice(0)) rmSync(one, { recursive: true, force: true }); });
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

test("patched Nodes already installed are found in nvm and Homebrew, for this architecture only, newest first", () => {
  const home = scratch();
  const answers = new Map<string, NodeRuntime>();
  const at = (path: string, version: string, sqlite: string, arch = "arm64") => { executable(path); answers.set(path, { path, version, sqlite, arch }); };
  const nvm = (v: string) => join(home, ".nvm", "versions", "node", `v${v}`, "bin", "node");
  at(nvm("22.22.0"), "22.22.0", "3.50.4");
  at(nvm("24.21.0"), "24.21.0", "3.53.4");
  at(nvm("26.9.0"), "26.9.0", "3.53.4");
  at(nvm("24.23.0"), "24.23.0", "3.54.1", "x64");
  const candidates = nodeCandidates(home);
  expect(candidates).toEqual(expect.arrayContaining([nvm("22.22.0"), nvm("24.21.0"), nvm("26.9.0"), "/opt/homebrew/bin/node"]));
  const found = patchedNodesNearby(home, "arm64", path => answers.get(path) ?? { problem: "not here" }, candidates);
  expect(found.map(one => one.version)).toEqual(["26.9.0", "24.21.0"]);
  expect(found.every(one => isPatchedNodeSqlite(one.sqlite))).toBe(true);
});

test("the refusal says what runs, what works, and the one command that moves to a patched Node already here", () => {
  const old: NodeRuntime = { path: "/n/v22.22.0/bin/node", version: "22.22.0", sqlite: "3.50.4", arch: "arm64" };
  const patched: NodeRuntime = { path: "/n/v24.21.0/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: "arm64" };
  const fix = (node: string) => `toolroll update --node ${node} --yes`;
  const found = nodeFloorWords("The background service", old, [patched], fix);
  expect(found).toContain("The background service runs Node 22.22.0 (/n/v22.22.0/bin/node), whose SQLite 3.50.4 has the WAL-reset bug");
  expect(found).toContain("Node 22.23 or newer, Node 24.21 or newer, or Node 26 works");
  expect(found).toContain("A patched Node is already installed: /n/v24.21.0/bin/node (Node 24.21.0, SQLite 3.53.4). To move to it, run: toolroll update --node /n/v24.21.0/bin/node --yes.");
  const none = nodeFloorWords("The background service", old, [], fix);
  expect(none).toMatch(/Install one \(for example `nvm install 24`.*\), then run: toolroll update --node <path to its node> --yes\./);
});
