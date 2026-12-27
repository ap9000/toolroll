/**
 * What a launch that works alone sees of a Linux computer: an empty read-only root with this computer's folders bound
 * read-only into it. Binding "/" whole would bring every mount along, also one that lies under another at the same path
 * (systemd's automount under binfmt_misc). bubblewrap leaves such a one writable, and it shows again once the upper one
 * goes. So a folder with a stack anywhere below it comes as its entries, and only the top of the stack comes along.
 *
 * The mounts are read from the kernel's list. Looking at an automount itself could make the system mount it.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { personPath, within } from "./program-folders.js";

/** These have a private stand-in (toolroll-guard.ts `mounts` and `namespace`). */
const REPLACED = ["/proc", "/dev", "/run"];
/** Where a desktop mounts a drive that is plugged in. A mount made while the launch runs reaches it, and is writable. */
const DRIVES = ["/media", "/mnt"];

export type QuietWorld = {
  /** Where the whole view starts. */
  start: string[];
  /** Read-only, whatever is mounted below it. */
  bring: (path: string) => string[];
  /** Folders that `start` left out. */
  left: string[];
};

export function quietWorld(): QuietWorld {
  const stacked = new Set<string>(), top = new Map<string, boolean>();
  for (const line of readFileSync("/proc/self/mountinfo", "utf8").trim().split("\n")) {
    const [seen, of] = line.split(" - ") as [string, string];
    const at = seen.split(" ")[4]!.replace(/\\([0-7]{3})/g, (_all, code: string) => String.fromCharCode(parseInt(code, 8)));
    if (top.has(at)) stacked.add(at);
    top.set(at, /^autofs .*\bdirect\b/.test(of));
  }
  const bring = (path: string): string[] => {
    if (top.get(path) === true) return ["--dir", path];
    if (![...stacked].some(at => at !== path && within(at, path))) return ["--ro-bind-try", path, path];
    return ["--dir", path, ...entries(path)];
  };
  const entries = (path: string, left: string[] = []): string[] => {
    let found;
    // What this account can't list, the launch couldn't reach either.
    try { found = readdirSync(path, { withFileTypes: true }); } catch { return []; }
    return found.flatMap(one => {
      const each = join(path, one.name);
      if (left.includes(each)) return [];
      if (!one.isSymbolicLink()) return one.isDirectory() ? bring(each) : ["--ro-bind-try", each, each];
      try { return ["--symlink", readlinkSync(each), each]; } catch { return []; }
    });
  };
  const tools = [dirname(process.execPath), ...personPath().split(":")];
  const left = [...REPLACED, ...DRIVES.filter(drive => !tools.some(path => within(path, drive)))];
  return { start: entries("/", left), bring, left };
}
