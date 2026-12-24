import { basename, dirname, join, relative } from "node:path";
import { accessSync, constants, lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { insideClone, secretName, readSettings, type Context } from "../turbo-guardrails.js";

// Never treat a dangling symlink or an unreadable ancestor as a new file.
function resolveTurboPath(absolute: string): string | null {
  let dir = absolute;
  const suffix: string[] = [];
  while (true) {
    try {
      if (lstatSync(dir, { throwIfNoEntry: false })) return join(realpathSync.native(dir), ...suffix);
    } catch { return null; }
    if (dirname(dir) === dir) return null;
    suffix.unshift(basename(dir));
    dir = dirname(dir);
  }
}

function isNewTurboFile(absolute: string) {
  return !lstatSync(absolute, { throwIfNoEntry: false });
}

// Read incrementally so a single huge directory cannot defeat the entry limit.
function* entries(root: string) {
  const directory = opendirSync(root);
  try {
    for (let entry; (entry = directory.readSync());) yield entry;
  } finally { directory.closeSync(); }
}

function hasSecretFile(clone: string, root: string, recursiveGrep = false) {
  const restricted = (name: string) => readSettings.test(name) || name.toLowerCase() === "node_modules";
  try {
    const real = realpathSync.native(root);
    if (recursiveGrep) {
      if ([root,real].some(path => relative(clone,path).split("/").some(restricted))) return true;
      if (statSync(real).isFile()) return !insideClone(clone,real);
    }
    const dirs = [real];
    let left = 20_000;
    while (dirs.length) {
      const dir = dirs.pop()!;
      if (!insideClone(clone,dir)) return true;
      for (const entry of entries(dir)) {
        if (--left <= 0 || secretName(entry.name,entry.isDirectory())) return true;
        // grep -r can read hidden settings and dependencies the normal walk skips.
        if (recursiveGrep && (restricted(entry.name) || entry.isSymbolicLink())) return true;
        if (entry.isDirectory() && (entry.name === ".git" || entry.name === "node_modules")) continue;
        const path = join(dir,entry.name);
        if (entry.isSymbolicLink()) {
          const target = realpathSync.native(path);
          if (!insideClone(clone,target) || relative(clone,target).split("/").some(v => secretName(v))) return true;
        } else if (entry.isDirectory()) dirs.push(path);
      }
    }
    return false;
  } catch { return true; }
}

export function turboPaths(clone: string, cwd: string | null): Omit<Context,"paused"|"scopes"> {
  return {
    clone, cwd, resolvePath:resolveTurboPath, isNewFile:isNewTurboFile,
    isDirectory: path => statSync(path,{throwIfNoEntry:false})?.isDirectory() === true,
    isFile: path => statSync(path,{throwIfNoEntry:false})?.isFile() === true,
    hasSecretFile: (root,recursiveGrep) => hasSecretFile(clone,root,recursiveGrep),
    globMatches(dir,suffix) {
      const matches: string[] = [];
      let left = 20_000;
      for (const entry of entries(dir)) {
        if (--left <= 0) throw Error("Too many files");
        if (!entry.name.startsWith(".") && entry.name.endsWith(suffix)) matches.push(join(dir,entry.name));
      }
      return matches;
    },
    localBin(name) {
      const path = join(clone,"node_modules",".bin",name);
      const real = realpathSync.native(path);
      if (!insideClone(clone,real) || !statSync(real).isFile()) return false;
      accessSync(real,constants.X_OK);
      return true;
    },
  };
}
