/** Two Node floors, each said the same everywhere a person or npm reads it.
 * - The command's own (src/bin.ts): the first Node 22 the whole store works on, 22.20.0 (each official release checked
 *   by hand, 2026-11-13). Node 22.13.0–22.15.1 bundle SQLite without FTS5 ("no such module: fts5"); on 22.16.0–22.19.0
 *   node:sqlite fails the store's writes. It stays low so `toolroll update --node <path>` runs on an older Node.
 * - Starting Toolroll: a Node whose SQLite has the WAL-reset fix (3.51.3+, or 3.50.7 / 3.44.6), which the engine and
 *   `up` refuse without (engine-sqlite-floor.ts): Node 22.23+, 24.21+ or 26. npm's engines, install.sh and the docs say
 *   that one. */
import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (file: string) => readFileSync(resolve(file), "utf8");
const bin = read("src/bin.ts");
const floor = bin.match(/const FLOOR = \{ major: (\d+), minor: (\d+) \} as const;/);

const ENGINES = "^22.23.0 || ^24.21.0 || >=26.0.0";

test("the bin's floor is the first Node 22 the store works on, and npm's engines name the patched-SQLite Nodes", () => {
  expect(floor?.slice(1)).toEqual(["22", "20"]);
  const manifest = JSON.parse(read("package.json")) as { engines: { node: string } };
  expect(manifest.engines.node).toBe(ENGINES);
  const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { engines?: { node?: string } }> };
  expect(lock.packages[""]?.engines?.node).toBe(ENGINES);
  // The words a person reads name the same Nodes the engines do.
  expect(read("src/engine-sqlite-floor.ts")).toContain('"Node 22.23 or newer, Node 24.21 or newer, or Node 26"');
  // The fast check also refuses a Node above the floor whose SQLite has no FTS5.
  expect(bin).toContain('CREATE VIRTUAL TABLE fts5_probe USING fts5(x)');
});

test("install.sh, the README and the guides say 22.23+, 24.21+ or 26, and nothing a person reads names an old floor", () => {
  const install = read("install.sh");
  expect(install).toContain('[ "$minor" -lt 20 ]');
  expect(install).toContain('[ "$sqlite_ok" != "yes" ]');
  expect(install.match(/Node\.js 22\.23\+, 24\.21\+ or 26/g)?.length).toBe(3);
  expect(read("README.md")).toContain("Node.js 22.23+, 24.21+ or 26");
  for (const file of ["README.md", "install.sh", "llms.txt", "CONTRIBUTING.md", "docs/team-server.md", "docs/guide/getting-started.md", "docs/guide/linux.md", "src/guides.ts"]) {
    expect(read(file), file).not.toMatch(/22\.13(?![\d])/);
    expect(read(file), file).not.toMatch(/22\.20(?![\d])/);
  }
});
