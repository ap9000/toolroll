/**
 * What `npm run ready` found, kept beside the repository's Git data under the exact tree it tested. Every worktree of
 * the clone sees it, Git can't track it, and changing one byte of the code makes it another tree.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const KEEP = 50;
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const folder = root => join(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir"), "toolroll-ready");
export const treeOf = root => git(root, "rev-parse", "HEAD^{tree}");

export const scopeOf = branch => branch.startsWith("release-") ? "release" : "branch";

export function writeProof(root, proof) {
  const dir = folder(root), path = join(dir, proof.tree + ".json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path + ".new", JSON.stringify({ schema: "toolroll.ready/v2", ...proof }, null, 2) + "\n");
  renameSync(path + ".new", path);
  const kept = readdirSync(dir).filter(name => name.endsWith(".json")).map(name => ({ name, at: statSync(join(dir, name)).mtimeMs })).sort((a, b) => b.at - a.at);
  for (const { name } of kept.slice(KEEP)) rmSync(join(dir, name), { force: true });
  return path;
}

function readProof(root, tree) {
  try {
    const proof = JSON.parse(readFileSync(join(folder(root), tree + ".json"), "utf8"));
    return proof.schema === "toolroll.ready/v2" && proof.tree === tree ? proof : null;
  } catch { return null; }
}

/** What check:push says about the proof: one or more lines, the first starting with OK or WARN. Never a failure. */
export function proofNote(root) {
  const proof = readProof(root, treeOf(root));
  if (proof === null) return ["WARN No proof for this commit. Run npm run ready before you push."];
  if (git(root, "status", "--porcelain") !== "") return ["WARN The proof covers your last commit, not the changes you haven't committed."];
  if (!proof.ok) return [`WARN npm run ready found ${proof.failures.length} failure${proof.failures.length === 1 ? "" : "s"} in this commit.`];
  try {
    const main = git(root, "rev-parse", "--verify", "refs/remotes/origin/main^{commit}");
    if (main !== proof.main || git(root, "merge-base", main, "HEAD") !== proof.base) {
      return ["WARN The proof compared this commit with an older main. Run npm run ready again."];
    }
    if (proof.scope !== "release" && proof.scope !== scopeOf(git(root, "rev-parse", "--abbrev-ref", "HEAD"))) {
      return ["WARN The proof doesn't cover the release checks. Run npm run ready again."];
    }
  } catch { return ["WARN Couldn't verify the proof against origin/main. Fetch main and run npm run ready again."]; }
  const open = proof.checks.filter(one => one.state === "not covered").map(one => one.check);
  return ["OK npm run ready passed for this commit.", ...open.length ? [`Not covered: ${open.join(", ")}.`] : []];
}
