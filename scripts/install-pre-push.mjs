import { constants, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { extractTree, objectsOf, readGit, treeOf, writtenPathsProblem } from "./deploy-git.mjs";

const here = import.meta.dirname;
const read = path => readFileSync(path, "utf8");

function install(common) {
  const hooks = resolve(common, "hooks");
  if (!lstatSync(resolve(common, "objects")).isDirectory()) throw Error();
  mkdirSync(hooks, { recursive: true });
  if (!lstatSync(hooks).isDirectory()) throw Error();
  const hook = join(hooks, "pre-push"), local = join(hooks, "toolroll-pre-push");
  if (lstatSync(hook, { throwIfNoEntry: false })) throw Error();
  mkdirSync(local, { mode: 0o700 });
  try {
    // A checkout can change its scripts and dependencies after installation.
    for (const file of ["install-pre-push.mjs", "deploy-git.mjs"]) cpSync(join(here, file), join(local, file));
    const modules = realpathSync(join(here, "../node_modules"));
    if (!lstatSync(modules).isDirectory()) throw Error();
    cpSync(modules, join(local, "node_modules"), {
      recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
    });
    writeFileSync(hook, read(join(here, "../.githooks/pre-push")), { flag: "wx", mode: 0o755 });
  } catch (error) {
    rmSync(local, { recursive: true, force: true });
    throw error;
  }
}

function branches(input) {
  const updates = [];
  for (const line of input.split(/\r?\n/).filter(Boolean)) {
    const match = /^(\S+) ([a-f0-9]{40}) (\S+) ([a-f0-9]{40})$/.exec(line);
    if (!match) throw Error();
    const [, , head, ref, old] = match;
    if (ref.startsWith("refs/heads/") && !/^0+$/.test(head)) updates.push({ head, old });
  }
  return updates;
}

const repo = ["-C", process.cwd()], env = { PATH: process.env.PATH };
const git = (...args) => readGit(repo, args, env).trimEnd();

function materialize(root, commit, include) {
  const entries = treeOf(repo, commit, env).filter(one => include(one.path));
  if (entries.some(one => !["100644", "100755"].includes(one.mode)) || writtenPathsProblem(entries.map(one => one.path))) throw Error();
  const objects = objectsOf(repo, entries.map(one => one.id), env);
  for (const { id, path, mode } of entries) {
    const target = join(root, path), blob = objects.get(id);
    if (blob.type !== "blob") throw Error();
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blob.bytes, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
  }
}

async function check({ head, old }, main) {
  const root = mkdtempSync(join(here, "push-"));
  try {
    const judges = join(root, "judges"), work = join(root, "work");
    mkdirSync(work);
    materialize(judges, main, path => /^scripts\/[^/]+\.mjs$/.test(path)
      || path === "scripts/review-baseline.json" || path === ".github/workflows/wire-budgets.yml");
    const load = file => import(pathToFileURL(join(judges, "scripts", file + ".mjs")).href);
    const { plan, runChecks } = await load("pre-push");
    const { readPullRequest } = await load("gate-changes");
    const { reviewBaselinePath } = await load("guard-checks");
    const { production, reviewInput } = await load("review-lint");
    const { gatesText, changes, messages } = readPullRequest(repo[1], main, head);
    const gatePaths = changes.map(change => change.path);
    const branchPaths = new Set(gatePaths);
    const fresh = /^0+$/.test(old);
    const changed = fresh ? gatePaths : git("diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all",
      "--no-renames", "--name-only", "-z", old, head, "--").split("\0").filter(path => branchPaths.has(path));
    const selected = plan(changed);
    const before = read(join(judges, reviewBaselinePath));
    const all = changed.some(reviewInput), scope = new Set(changed);
    // The wire harness and ceilings stay at main while the application under test comes from the pushed commit.
    if (selected.wire) {
      extractTree(repo, main, work, env);
      const replace = ["src", reviewBaselinePath];
      if (selected.rust) replace.push("tui");
      if (selected.changelog) replace.push("CHANGELOG.md");
      for (const path of replace) rmSync(join(work, path), { recursive: true, force: true });
      symlinkSync(join(here, "node_modules"), join(work, "node_modules"), "dir");
    }
    if (all) mkdirSync(join(work, "src"), { recursive: true });
    // A reword can drop a disclosure, and main can lower a count without changing the pushed tree.
    materialize(work, head, path => path === reviewBaselinePath
      || (selected.review && production(path) && (all || scope.has(path)))
      || (selected.changelog && path === "CHANGELOG.md") || (selected.rust && path.startsWith("tui/"))
      || (selected.wire && path.startsWith("src/")));
    process.chdir(work);
    await runChecks(fresh ? main : old, changed, gatesText, { before, messages, gatePaths, evidence: join(here, "evidence") });
  } finally {
    process.chdir(repo[1]);
    rmSync(root, { recursive: true, force: true });
  }
}

const running = process.argv[2] === "--run";
try {
  if (running) {
    const updates = branches(read(0));
    if (updates.length) {
      const main = git("rev-parse", "--verify", "refs/remotes/origin/main^{commit}");
      for (const update of updates) await check(update, main);
    }
  } else install(process.argv[2]);
} catch {
  console.error(running
    ? ".githooks/pre-push:1 Cannot check pushed commits. Fetch origin/main and the destination branch, then retry."
    : ".githooks/pre-push:1 Check dependencies and the Git hooks folder. Existing hooks are never replaced.");
  process.exitCode = 1;
}
