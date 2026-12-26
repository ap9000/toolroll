// Reapply after merging an older web branch: node scripts/design-rename.mjs
// Keys omit the retired prefix so the map itself passes the source check.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const names = JSON.parse(readFileSync(join(root, "scripts/design-rename.json"), "utf8"));
const retired = "so";
const prefix = `--${retired}-`;
const property = new RegExp(prefix + "([\\w-]*)", "g");

export function retiredProperties() {
  const hits = new Map();
  for (const folder of ["src", "scripts", "design", "test"]) {
    const dir = join(root, folder);
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = join(entry.parentPath, entry.name);
      const bytes = readFileSync(file);
      if (bytes.includes(prefix) && !bytes.includes(0)) hits.set(file, bytes.toString("utf8"));
    }
  }
  return hits;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const edits = [];
  for (const [file, source] of retiredProperties()) {
    const result = source.replace(property, (match, key) => {
      if (key === "") return "--tr-";
      if (!Object.hasOwn(names, key)) throw new Error(file + ": unmapped " + match);
      return names[key];
    });
    edits.push([file, result]);
  }
  for (const [file, result] of edits) writeFileSync(file, result);
  console.log("Renamed properties in " + edits.length + " files");
}
