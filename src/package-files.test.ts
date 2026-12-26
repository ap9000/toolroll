import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { expect, test } from "vitest";

const root = join(import.meta.dirname, "..");

// scripts/deploy-browser.mjs installs the packed files only when they are exactly what a clean build makes.
test("npm packs every built file, and no test helper is built", () => {
  const built = readdirSync(join(root, "dist"), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/")).sort();
  const said = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: root, encoding: "utf8", maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "ignore"] });
  const [pack] = JSON.parse(said) as { files: { path: string }[] }[];
  expect(pack!.files.map(file => file.path).filter(path => path.startsWith("dist/")).sort()).toEqual(built);
});
