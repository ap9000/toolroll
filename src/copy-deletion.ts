import { lstatSync } from "node:fs";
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
      if (absent = missing.has(at)) break;
      const found = lstatSync(at, { throwIfNoEntry: false });
      if (absent = found === undefined) { missing.add(at); break; }
      if (!found!.isDirectory()) return true;
    }
    if (!absent) return true;
  }
  return false;
}
