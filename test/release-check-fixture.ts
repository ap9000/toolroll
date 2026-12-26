import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

// No background maintenance: its lock can vanish while a test copies the folder.
const gitIn = (dir: string, ...argv: string[]) => execFileSync("git", ["-C", dir, "-c", "maintenance.auto=false", "-c", "user.name=T", "-c", "user.email=t@example.invalid", ...argv], { encoding: "utf8" }).trim();
/** A repository in `dir` with `base` committed, then one commit with `change`; the base commit. */
const repoWith = (dir: string, base: Record<string, string>, change: Record<string, string>) => {
  const git = (...argv: string[]) => gitIn(dir, ...argv);
  git("init", "-q", "-b", "main");
  const write = (files: Record<string, string>) => { for (const [file, text] of Object.entries(files)) { mkdirSync(join(dir, file, ".."), { recursive: true }); writeFileSync(join(dir, file), text); } };
  write(base);
  git("add", "."); git("commit", "-qm", "base");
  const at = git("rev-parse", "HEAD");
  write(change);
  git("add", "."); git("commit", "-qm", "change");
  return at;
};
const script = resolve(import.meta.dirname, "../scripts/release-check.mjs");
/** These fixture repositories have no origin: compare with their own tags. */
// The machine the check budgets for, made exact (24 quiet cores: 8 unit workers, 4 app and 2 flows lanes, 3 upgrade workers).
const LOCAL_TAGS = { ...process.env, TOOLROLL_RELEASE_LOCAL_TAGS: "1", TOOLROLL_CHECK_CORES: "24", TOOLROLL_CHECK_LOAD: "0", TOOLROLL_UPGRADE_WORKERS: "" };

export { gitIn, repoWith, script, LOCAL_TAGS };
