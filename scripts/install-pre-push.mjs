import { createHash } from "node:crypto";
import { constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildCopy, COPIES } from "./build-copies.mjs";
import { extractTree, objectsOf, readGit, readsInPlace, treeOf, writtenPathsProblem } from "./deploy-git.mjs";

const here = import.meta.dirname;
const read = path => readFileSync(path, "utf8");
/** The hook's own copies: what reads the commits, then the checks and rules it runs inside Toolroll's guard. */
const OWN = ["install-pre-push.mjs", "build-copies.mjs", "deploy-git.mjs", "pre-push.mjs", "check-part.mjs", "gate-premerge.mjs", "quick-check.mjs", "guard-checks.mjs", "review-lint.mjs", "clean-gates.mjs", "gate-changes.mjs", "journey-words.mjs"];

/**
 * Whether this push runs inside Toolroll's guard, as when Toolroll publishes a finished task (src/publish.ts). Told by what
 * the guard does, never by a setting: nothing here can be written, and Toolroll's own folder is hidden. A file's
 * permissions give neither answer. Throws for a place that is only half like it.
 */
function guarded() {
  const refusal = folder => {
    try { rmSync(mkdtempSync(join(folder, "probe-")), { recursive: true }); return null; } catch (error) { return error.code; }
  };
  if (!["EPERM", "EROFS"].includes(refusal(here))) return false;
  const home = realpathSync(homedir()), own = join(home, ".toolroll");
  let hidden = false;
  // A Mac refuses even to look there. On Linux an empty folder that can't be written is mounted over it.
  try { hidden = lstatSync(own).dev !== lstatSync(home).dev && refusal(own) === "EROFS"; } catch (error) { hidden = error.code === "EPERM"; }
  if (!hidden) throw Error("This push can't write to Git's hooks folder, but it isn't inside Toolroll's guard. Push from a terminal of your own.");
  return true;
}

/** Say once when main has other versions of these copies. `text` gives main's file, or null. */
let compared = false;
function noteOlder(text) {
  const other = compared ? [] : OWN.filter(file => (text(`scripts/${file}`) ?? "") !== read(join(here, file)));
  compared = true;
  if (other.length > 0) console.log(`NOTE This hook's own copies differ from main's: ${other.join(", ")}. Refresh them as in "Before pushing" in CONTRIBUTING.md.`);
}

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
    for (const file of OWN) cpSync(join(here, file), join(local, file));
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
    if (!match) throw Error("Git described this push in a way the hook doesn't know, so nothing was checked.");
    const [, , head, ref, old] = match;
    if (ref.startsWith("refs/heads/") && !/^0+$/.test(head)) updates.push({ head, old });
  }
  return updates;
}

const repo = ["-C", process.cwd()], env = { PATH: process.env.PATH };
const git = (...args) => readGit(repo, args, env).trimEnd();

function materialize(root, commit, include) {
  const entries = treeOf(repo, commit, env).filter(one => include(one.path));
  const odd = entries.find(one => !["100644", "100755"].includes(one.mode));
  if (odd) throw Error(`${odd.path} in ${commit.slice(0, 9)} is a link, not a file.`);
  const problem = writtenPathsProblem(entries.map(one => one.path));
  if (problem) throw Error(`The files of ${commit.slice(0, 9)} can't be written: ${problem}.`);
  const objects = objectsOf(repo, entries.map(one => one.id), env);
  for (const { id, path, mode } of entries) {
    const target = join(root, path), blob = objects.get(id);
    if (blob.type !== "blob") throw Error(`${path} in ${commit.slice(0, 9)} isn't a file.`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, blob.bytes, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
  }
}

const NO_MAIN = "This clone has no origin/main to compare with. Run git fetch origin main, then push again.";
const NO_BRANCH = "The branch has commits on the server that this clone doesn't have. Fetch it, then push again.";
/** The commit, when this clone has it. */
function known(name, missing) {
  try { return git("rev-parse", "--verify", `${name}^{commit}`); } catch { throw Error(missing); }
}

/** One name for every file in a folder, by path, permissions and bytes, and for the Node and packages that would run them. */
function digest(folder) {
  const packages = join(here, "node_modules/.package-lock.json");
  const all = createHash("sha256").update(JSON.stringify([process.version, process.platform, existsSync(packages) ? read(packages) : ""]));
  for (const file of readdirSync(folder, { recursive: true, withFileTypes: true }).filter(one => one.isFile()).map(one => join(one.parentPath, one.name)).sort()) {
    const bytes = readFileSync(file);
    all.update(JSON.stringify([file.slice(folder.length), lstatSync(file).mode, bytes.length])).update(bytes);
  }
  return all.digest("hex");
}

/** Paths that differ between two commits, as Git names them without looking for renames. */
const differing = (one, other) => [...new Set([...one.keys(), ...other.keys()])].filter(path => one.get(path)?.id !== other.get(path)?.id || one.get(path)?.mode !== other.get(path)?.mode);

/**
 * The quick checks, for a push from inside Toolroll's guard. Another program in there can change any folder this one could
 * write, and can move origin/main. So nothing is written, no other program but Git is started, and the rules are the
 * hook's own copies: main gives the list of gates and the counts, only ever as text. A moved origin/main can make this
 * answer kinder, never run anything, and GitHub's required checks judge the same commits again.
 */
async function checkInGuard({ head, old }) {
  const at = readsInPlace(repo, env), { runChecks } = await import("./pre-push.mjs");
  const { reviewBaselinePath } = await import("./guard-checks.mjs"), { production } = await import("./review-lint.mjs");
  const known = (name, missing) => {
    try { return at.git(["rev-parse", "--verify", "--end-of-options", `${name}^{commit}`]).trim(); } catch { throw Error(missing); }
  };
  // Read first: a commit that can't be read has a reason of its own.
  const files = commit => new Map(at.treeOf(commit).map(one => [one.path, one])), pushed = files(head);
  const main = known("refs/remotes/origin/main", NO_MAIN), fresh = /^0+$/.test(old);
  if (!fresh) known(old, NO_BRANCH);
  const text = (tree, paths) => {
    const wanted = paths.filter(path => tree.has(path));
    const link = wanted.find(path => !["100644", "100755"].includes(tree.get(path).mode));
    if (link) throw Error(`${link} is a link, not a file.`);
    const objects = at.objectsOf(wanted.map(path => tree.get(path).id));
    return new Map(wanted.map(path => [path, objects.get(tree.get(path).id).bytes.toString("utf8")]));
  };
  const gatePaths = differing(files(at.git(["merge-base", main, head]).trim()), pushed), branch = new Set(gatePaths);
  const changed = fresh ? gatePaths : differing(files(old), pushed).filter(path => branch.has(path));
  const workflow = ".github/workflows/wire-budgets.yml", gates = "scripts/gate-files.json", rules = text(files(main), [workflow, gates, reviewBaselinePath, ...OWN.map(file => `scripts/${file}`)]);
  noteOlder(path => rules.get(path));
  const held = text(pushed, [...pushed.keys()].filter(path => path === reviewBaselinePath || path === "CHANGELOG.md" || production(path)));
  // A message counts only as its own commit has it, by that commit's id.
  const commits = at.git(["rev-list", `${main}..${head}`]).split("\n").filter(Boolean), bodies = at.objectsOf(commits);
  const messages = commits.map(id => bodies.get(id).bytes.toString("utf8")).filter(raw => raw.split("\n\n", 1)[0].match(/^parent /gm)?.length !== 2)
    .map(raw => raw.slice(raw.indexOf("\n\n") + 2));
  await runChecks(fresh ? main : old, changed, rules.get(gates) ?? null, {
    before: rules.get(reviewBaselinePath) ?? null, messages, gatePaths,
    commit: { workflow: rules.get(workflow), list: () => [...held.keys()], text: path => held.get(path) ?? null },
  });
}

/**
 * A private folder for what a push builds: apart from the judges, and where Toolroll's guard lets no agent look or write.
 * An agent at work shares the temporary folder, so it could change a build there, or leave a Cargo config above it.
 */
function buildFolder() {
  const home = realpathSync(homedir()), own = join(home, ".toolroll"), builds = join(own, "push-builds");
  for (const dir of [own, builds]) {
    try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error?.code !== "EEXIST") throw error; }
    const held = lstatSync(dir);
    if (!held.isDirectory() || held.isSymbolicLink() || (process.getuid && held.uid !== process.getuid())) throw Error(`${dir} isn't a folder of this user's own.`);
  }
  // Cargo reads a config from every folder above. Only the person's own, in their home folder, belongs there.
  for (let dir = builds; ; dir = dirname(dir)) {
    for (const name of ["config", "config.toml"]) {
      const config = join(dir, ".cargo", name);
      if (dir !== home && lstatSync(config, { throwIfNoEntry: false })) throw Error(`${config} would change how Rust builds here. Remove it, then push again.`);
    }
    if (dir === dirname(dir)) break;
  }
  return mkdtempSync(join(builds, "push-"));
}

async function check({ head, old }, main) {
  const root = mkdtempSync(join(here, "push-")), builds = [];
  try {
    const outside = () => {
      const dir = buildFolder();
      builds.push(dir);
      return dir;
    };
    const judges = join(root, "judges"), work = join(root, "work");
    mkdirSync(work);
    materialize(judges, main, path => /^scripts\/[^/]+\.mjs$/.test(path)
      || path === "scripts/review-baseline.json" || path === ".github/workflows/wire-budgets.yml");
    noteOlder(path => existsSync(join(judges, path)) ? read(join(judges, path)) : null);
    const load = file => import(pathToFileURL(join(judges, "scripts", file + ".mjs")).href);
    const { designOutput, plan, runChecks } = await load("pre-push");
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
    // Rust includes files outside the workspace and opens others at runtime. Only a full tree covers both.
    const rust = selected.rust ? outside() : undefined;
    if (rust) extractTree(repo, head, rust, env);
    // Keep the harness on main. The pushed ceilings need their own gate disclosure.
    const pages = path => path.startsWith("src/") || path.startsWith("design/") || /^test\/perf\/[^/]*ceilings\.json$/.test(path);
    if (selected.wire) {
      extractTree(repo, main, work, env);
      const replace = ["src", "design", reviewBaselinePath, ...treeOf(repo, main, env).map(one => one.path).filter(path => pages(path) && !path.startsWith("src/") && !path.startsWith("design/"))];
      if (selected.changelog) replace.push("CHANGELOG.md");
      for (const path of replace) rmSync(join(work, path), { recursive: true, force: true });
    }
    if (all) mkdirSync(join(work, "src"), { recursive: true });
    // A reword can drop a disclosure, and main can lower a count without changing the pushed tree.
    materialize(work, head, path => path === reviewBaselinePath
      || (selected.review && production(path) && (all || scope.has(path)))
      || (selected.changelog && path === "CHANGELOG.md")
      || (selected.wire && pages(path)));
    const journeys = join(root, "journeys");
    // An older main doesn't ask for it, and doesn't have it.
    if (selected.journeys) {
      const { READS } = await load("journey-words");
      materialize(journeys, head, path => READS.test(path));
    }
    // Everything the page budgets read. The same files give the same bytes, so a pass holds for them, and only for them.
    const passed = join(here, "passed");
    let build, wire, sizes;
    if (selected.wire) {
      build = outside();
      cpSync(work, build, { recursive: true, mode: constants.COPYFILE_FICLONE });
      const pushed = path => path === "scripts/browser-build.mjs" || designOutput(path);
      for (const { path } of treeOf(repo, main, env)) if (pushed(path)) rmSync(join(build, path), { force: true });
      materialize(build, head, pushed);
      wire = join(passed, main + "-" + digest(build));
      sizes = wire + "-sizes";
      symlinkSync(join(here, "node_modules"), join(work, "node_modules"), "dir");
      if (!existsSync(wire) || !existsSync(sizes)) cpSync(join(here, "node_modules"), join(build, "node_modules"), {
        recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
      });
    }
    process.chdir(work);
    const told = await runChecks(fresh ? main : old, changed, gatesText,
      { before, messages, gatePaths, build, rust, evidence: join(here, "evidence"), cargo: resolve(here, "../../toolroll-cargo"), journeys, wirePassed: wire !== undefined && existsSync(wire), sizesPassed: wire !== undefined && existsSync(sizes) });
    if (wire !== undefined && (told?.wire || told?.sizes)) {
      mkdirSync(passed, { recursive: true });
      for (const name of readdirSync(passed)) if (Date.now() - lstatSync(join(passed, name)).mtimeMs > 14 * 86_400_000) rmSync(join(passed, name));
      if (told.wire) writeFileSync(wire, "");
      if (told.sizes) writeFileSync(sizes, "");
    }
  } finally {
    process.chdir(repo[1]);
    for (const folder of builds) rmSync(folder, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

const running = process.argv[2] === "--run";
try {
  if (running) {
    // Read whatever the answer, or Git may find nobody listening.
    const updates = branches(read(0)), copy = buildCopy(process.argv[4]);
    if (copy) console.log(`SKIP Pre-push checks. This push goes to a build copy named in ${COPIES}, not to GitHub.`);
    if (updates.length && !copy) {
      if (guarded()) for (const update of updates) await checkInGuard(update);
      else {
        const main = known("refs/remotes/origin/main", NO_MAIN);
        for (const { old } of updates) if (!/^0+$/.test(old)) known(old, NO_BRANCH);
        for (const update of updates) await check(update, main);
      }
    }
  } else install(process.argv[2]);
} catch (error) {
  console.error(running
    ? `.githooks/pre-push:1 This push wasn't checked, so it was stopped. ${String(error?.message || error).split("\n")[0]}`
    : ".githooks/pre-push:1 Check dependencies and the Git hooks folder. Existing hooks are never replaced.");
  process.exitCode = 1;
}
