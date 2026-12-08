/** The Node SQLite floor's helpers: what a person-named Node says it is, the Node paths listed (never run), and the words a
 * refusal uses. Each Node is a stand-in answer or this test's own Node; nothing outside a temporary folder is read. */
import { afterEach, expect, test } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeCandidates, nodeFloorWords, readNodeRuntime, type NodeRuntime } from "./engine-sqlite-floor.js";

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

test("Node paths here are listed, never run: a planted `node` in nvm's folder is not executed", () => {
  const home = scratch();
  const ran = join(home, "ran");
  const nvm = (v: string) => join(home, ".nvm", "versions", "node", `v${v}`, "bin", "node");
  // A stand-in that would leave a file behind if anything ran it.
  for (const path of [nvm("24.21.0"), nvm("26.9.0")]) { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, `#!/bin/sh\ntouch ${JSON.stringify(ran)}\n`); chmodSync(path, 0o755); }
  const found = nodeCandidates(home, undefined, path => path.startsWith(home) && existsSync(path));
  expect(found).toEqual([nvm("24.21.0"), nvm("26.9.0")]);
  const words = nodeFloorWords("This computer", { path: "/old/node", version: "22.22.0", sqlite: "3.50.4", arch: "arm64" }, found, path => `toolroll update --node ${path} --yes`);
  expect(words).toContain(`Node executables on this computer (not checked; \`<path> --version\` says which): ${nvm("24.21.0")}, ${nvm("26.9.0")}.`);
  expect(existsSync(ran)).toBe(false);
});

test("the refusal says what runs, what works, and the one command that moves to a patched Node already here", () => {
  const old: NodeRuntime = { path: "/n/v22.22.0/bin/node", version: "22.22.0", sqlite: "3.50.4", arch: "arm64" };
  const patched: NodeRuntime = { path: "/n/v24.21.0/bin/node", version: "24.21.0", sqlite: "3.53.4", arch: "arm64" };
  const fix = (node: string) => `toolroll update --node ${node} --yes`;
  const found = nodeFloorWords("The background service", old, [old.path, patched.path], fix);
  expect(found).toContain("The background service runs Node 22.22.0 (/n/v22.22.0/bin/node), whose SQLite 3.50.4 has the WAL-reset bug");
  expect(found).toContain("Node 22.23 or newer, Node 24.21 or newer, or Node 26 from nodejs.org works: they bundle a fixed SQLite. A distribution's nodejs that uses the system's SQLite works only when that SQLite is 3.51.3 or newer.");
  expect(found).toContain("Node executables on this computer (not checked; `<path> --version` says which): /n/v24.21.0/bin/node. Pick one whose version is one of those, or install one");
  expect(found).toMatch(/then run: toolroll update --node <path to that node> --yes\.$/);
  const none = nodeFloorWords("The background service", old, [], fix);
  expect(none).toMatch(/Install one \(for example `nvm install 24`.*\), then run: toolroll update --node <path to that node> --yes\./);
});
