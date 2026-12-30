import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The identity a test's commits carry. */
const TEST_GIT_NAME = "t";
const TEST_GIT_EMAIL = "t@t";

/**
 * Git never guesses an identity from the host name (user.useConfigOnly): on macOS it would, on a Linux runner or
 * container it can't, so a test that forgot to set one passed on the Mac and failed in CI (0.9.76). Every test file's
 * fresh home starts with this and QUIET_GIT alone (test/setup-state.ts); a test that commits asks for withGitIdentity.
 */
export const NO_GUESSED_IDENTITY = "[user]\n\tuseConfigOnly = true\n";

/** Git tidies a repository in the background after a commit. A test that copies or removes the repository just then finds
 * a file of its folder gone, so no test's git does. */
export const QUIET_GIT = "[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n";

/**
 * Give a home (this test file's own, by default) a ~/.gitconfig with the test identity, where a real operator keeps
 * theirs: the plane's git carries it (carriedSettings). Hostname guessing stays off. Replaces any ~/.gitconfig there.
 */
export function withGitIdentity(home: string = homedir()): string {
  const path = join(home, ".gitconfig");
  writeFileSync(path, `[user]\n\tname = ${TEST_GIT_NAME}\n\temail = ${TEST_GIT_EMAIL}\n\tuseConfigOnly = true\n${QUIET_GIT}`);
  return path;
}

/** A fresh repository on main at `repo` with one commit of README.md ("hello"), committed as Test <test@example.com>
 * through the caller's own git runner. */
export async function initRepo(git: (args: string[]) => Promise<unknown>, repo: string, add = ".", message = "first"): Promise<void> {
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(repo, { recursive: true });
  await git(["init", "-q", "-b", "main"]);
  await git(["config", "user.email", "test@example.com"]);
  await git(["config", "user.name", "Test"]);
  await writeFile(join(repo, "README.md"), "hello\n");
  await git(["add", add]);
  await git(["commit", "-qm", message]);
}
