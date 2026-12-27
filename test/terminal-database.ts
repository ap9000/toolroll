import { writeFileSync } from "node:fs";
import { join } from "node:path";

/** The caller owns and removes this throwaway terminal world. */
export function terminalDatabase(root: string): string {
  const file = join(root, "terminal.db");
  writeFileSync(file, "private", { flag: "wx", mode: 0o600 });
  return file;
}
