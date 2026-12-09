/** The Node floor, said the same everywhere a person or npm reads it:
 * - The hard floor (src/bin.ts, package.json engines, install.sh): the first Node 22 the whole store works on,
 *   22.20.0 (each official release checked by hand, 2026-11-13). Node 22.13.0–22.15.1 bundle SQLite without FTS5
 *   ("no such module: fts5"); on 22.16.0–22.19.0 node:sqlite fails the store's writes.
 * - Recommended patched SQLite (engine-sqlite-floor.ts): Node 22.23+, 24.21+ or 26 (SQLite 3.51.3+, 3.50.7+, or
 *   3.44.6+). Older bundled or distro SQLite starts normally with a once-per-start warning rather than refusing. */
import { expect, test } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (file: string) => readFileSync(resolve(file), "utf8");
const bin = read("src/bin.ts");
const floor = bin.match(/const FLOOR = \{ major: (\d+), minor: (\d+) \} as const;/);

const ENGINES = ">=22.20.0";

test("the bin's floor and npm's engines match the first Node 22 the store works on, while patched-SQLite Nodes are named in warnings", () => {
  expect(floor?.slice(1)).toEqual(["22", "20"]);
  const manifest = JSON.parse(read("package.json")) as { engines: { node: string } };
  expect(manifest.engines.node).toBe(ENGINES);
  const lock = JSON.parse(read("package-lock.json")) as { packages: Record<string, { engines?: { node?: string } }> };
  expect(lock.packages[""]?.engines?.node).toBe(ENGINES);
  expect(read("src/engine-sqlite-floor.ts")).toContain('"Node 22.23+, 24.21+ or 26"');
  // The fast check still refuses a Node above the floor whose SQLite has no FTS5.
  expect(bin).toContain('CREATE VIRTUAL TABLE fts5_probe USING fts5(x)');
});

test("install.sh, the README and the guides name the 22.20 floor, recommend 22.23+/24.21+/26, and never name 22.13", () => {
  const install = read("install.sh");
  expect(install).toContain('[ "$minor" -lt 20 ]');
  expect(install).toContain('[ "$sqlite_ok" != "yes" ]');
  expect(install.match(/Node\.js 22\.20 or newer/g)?.length).toBe(3);
  expect(install).toContain("Install Node 22.23+, 24.21+ or 26 from nodejs.org/nvm/NodeSource — then run: toolroll update --node <path> --yes.");
  expect(read("README.md")).toContain("Node.js 22.20+");
  expect(read("README.md")).toContain("22.23+, 24.21+ or 26");
  for (const file of ["README.md", "install.sh", "llms.txt", "CONTRIBUTING.md", "docs/team-server.md", "docs/guide/getting-started.md", "docs/guide/linux.md", "src/guides.ts"]) {
    expect(read(file), file).not.toMatch(/22\.13(?![\d])/);
    expect(read(file), file).toMatch(/22\.20(?![\d])/);
  }
});
