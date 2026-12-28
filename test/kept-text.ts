/** Everything a store and its evidence folder hold, as one text: what "kept nowhere" is checked against. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Store } from "../src/store.js";

export function keptText(store: Store, root: string): string {
  const tables = store.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  const files = existsSync(root) ? readdirSync(root, { recursive: true, withFileTypes: true }).filter(one => one.isFile()) : [];
  return [...tables.map(one => JSON.stringify(store.handle.prepare(`SELECT * FROM "${one.name}"`).all())), ...files.map(one => readFileSync(join(one.parentPath, one.name), "utf8"))].join("\n");
}
