import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** Every tracked file with git's mark: lowercase is "assume unchanged", S is "skip". */
export const copyMarksArgs = ["ls-files", "-v", "-z", "--full-name"];

/** Whether a copy about to be deleted holds a file git was told to ignore changes to: status can't vouch for that one.
 * A skipped file that simply isn't there (a sparse project's) hides nothing. */
export function copyMayHideWork(folder: string, listing: string): boolean {
  const missing = new Set<string>();
  for (const entry of listing.split("\0")) {
    if (entry === "" || /^[A-RT-Z] /.test(entry)) continue;
    if (!entry.startsWith("S ")) return true;
    let at = folder, absent = false;
    for (const part of entry.slice(2).split("/")) {
      at = join(at, part);
      absent = missing.has(at);
      if (absent) break;
      const found = lstatSync(at, { throwIfNoEntry: false });
      if (found === undefined) { absent = true; missing.add(at); break; }
      if (!found.isDirectory()) return true;
    }
    if (!absent) return true;
  }
  return false;
}

/** Every commit the history (reflog) in these git folders names. Git's own `--reflog` skips logs it reaches through a
 * link, as a checkout's read view has them, so a commit only the reflog still holds would look like nothing. Throws on
 * anything it can't read whole. */
export function reflogCommits(gitDirs: readonly string[]): string[] {
  const commits = new Set<string>();
  const walk = (path: string) => {
    const found = lstatSync(path, { throwIfNoEntry: false });
    if (found === undefined) return;
    if (found.isDirectory()) { for (const name of readdirSync(path)) walk(join(path, name)); return; }
    if (!found.isFile()) throw new Error("a history file is a link");
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (line === "") continue;
      const ids = /^([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{40}|[0-9a-f]{64}) /.exec(line);
      if (ids === null) throw new Error("a history file couldn't be read");
      for (const id of ids.slice(1)) if (!/^0+$/.test(id)) commits.add(id);
    }
  };
  for (const folder of new Set(gitDirs)) walk(join(folder, "logs"));
  return [...commits];
}
