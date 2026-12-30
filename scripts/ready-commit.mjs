#!/usr/bin/env node
/**
 * npm run ready:commit [-- <commit>]: judge the one commit you are about to push, the last one by default.
 *
 * A proof from `npm run ready` holds for the code. These checks read the commits themselves, their messages too, so
 * squashing or rewording changes their answer. As on GitHub, the rules are main's copy of them, never this branch's.
 * It takes seconds. `ready` and `check:push` run it too.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { namesIn } from "./public-names.mjs";

const MAX = 512 * 1024 * 1024;
const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: MAX, stdio: ["ignore", "pipe", "pipe"] });

/** This person's own words, from this computer and the machines file: their account, their computers' names and
 * addresses, and any `private` words listed there. Short or general ones would match ordinary code. */
export function ownWords(config = {}, here = { user: userInfo().username, home: homedir(), host: hostname() }) {
  const hosts = (config.machines ?? []).flatMap(one => String(one.host ?? "").split("@")).filter(one => /[.-]|\d/.test(one) || one.length > 7);
  const words = [here.user, here.home.split("/").at(-1), here.host, here.host.split(".")[0], ...hosts, ...hosts.map(one => /^[\d.]+$/.test(one) ? one : one.split(".")[0])]
    .filter(one => one.length > 4 && !["runner", "localhost", "ubuntu", "toolroll", "builder"].includes(one.toLowerCase()));
  return [...new Set([...words, ...config.private ?? []].map(one => one.toLowerCase()))];
}

/** Each line a patch from `git log` adds, with its commit, file and line. A hunk's header says how many lines it holds, and
 * only outside one is anything a header, so no added line can pass for one. In a merge, only what neither side had. */
function* addedLines(patch) {
  let commit = "", file = "", line = 0, fresh = 0, before = [];
  for (const text of patch.split("\n")) {
    if (fresh > 0 || before.some(left => left > 0)) {
      if (text.startsWith("\\")) continue;
      const marks = text.slice(0, before.length);
      if (marks.includes("-")) { before = before.map((left, side) => left - (marks[side] === "-" ? 1 : 0)); continue; }
      before = before.map((left, side) => left - (marks[side] === " " ? 1 : 0));
      fresh--;
      line++;
      if (/^\++$/.test(marks)) yield { commit, file, line, text: text.slice(marks.length) };
    } else if (text.startsWith("commit ")) commit = text.slice(7);
    else if (text.startsWith("+++ ")) file = text.slice(4).replace(/^"?b\//, "").replace(/["\t]$/, "");
    else if (/^@@+ /.test(text)) {
      const ranges = [...text.split(/ @@+/)[0].matchAll(/[-+](\d+)(?:,(\d+))?/g)].map(one => [Number(one[1]), Number(one[2] ?? 1)]);
      const [start, count] = ranges.pop();
      line = start - 1;
      fresh = count;
      before = ranges.map(one => one[1]);
    }
  }
}

/** Where a push would make something personal public: the message, file names and added lines of every commit in it, since
 * a later commit that takes something out doesn't take it back. Says where, never what. Not the author of a commit,
 * which Git takes from the person's own settings. */
export function namesProblems(root, { sha, main, words }) {
  const problems = new Set(), range = `${main}..${sha}`, dir = mkdtempSync(join(tmpdir(), "ready-names-"));
  const kind = text => words.some(word => text.toLowerCase().includes(word)) ? "private name of yours" : namesIn(text)[0]?.split(":")[0] ?? null;
  const ids = [];
  const look = (where, text) => { const found = kind(text); if (found !== null) problems.add(`${where} has a ${found}.`); };
  try {
    for (const entry of git(root, "log", "-z", "--no-notes", "--no-show-signature", "--format=%h%n%B", range).split("\0").filter(Boolean)) {
      const [id, ...rest] = entry.split("\n");
      ids.push(id);
      for (const line of rest) look(`The message of ${id}`, line);
    }
    // The same commits in the same order: after an empty field its id, then its files.
    const names = git(root, "log", "-z", "--no-show-signature", "--no-renames", "--diff-merges=combined", "--name-only", "--format=%x00%h", range).split("\0");
    let commit = "";
    names.forEach((name, at) => {
      if (names[at - 1] === "" && name === ids[0]) commit = ids.shift();
      else if (name !== "") look(`A file name in ${commit}`, name.replace(/^\n/, ""));
    });
    // Every file is read as text, whatever it holds and whatever .gitattributes calls it.
    writeFileSync(join(dir, "attributes"), "* diff\n");
    if (ids.length > 0) throw new Error("Couldn't read the file names of every commit.");
    const patch = git(root, `--attr-source=${git(root, "hash-object", "-t", "tree", "/dev/null").trim()}`, "-c", `core.attributesFile=${join(dir, "attributes")}`, "-c", "core.quotePath=false",
      "log", "--no-notes", "--no-show-signature", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", "--text", "--diff-merges=combined", "-p", "-U0",
      "--src-prefix=a/", "--dst-prefix=b/", "--format=commit %h", range);
    for (const one of addedLines(patch)) {
      const where = kind(one.file) === null ? `${one.file}:${one.line}` : `A file with a private name, line ${one.line}`;
      look(`${where}, added in ${one.commit},`, one.text);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  return [...problems];
}

function machinesFile() {
  const file = process.env.TOOLROLL_READY_CONFIG ?? join(homedir(), ".config/toolroll-ready/machines.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
}

/** Each check of the commit `sha` against the newest main known here, in the shape ready.mjs keeps results. */
export function judgeCommit(root, { sha, ref = "refs/remotes/origin/main", words = ownWords(machinesFile()) }) {
  const main = git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`).trim(),
    // The judges only run when they are started by their real path, and macOS keeps its temporary folder behind a link.
    dir = realpathSync(mkdtempSync(join(tmpdir(), "ready-commit-")));
  try {
    const tar = execFileSync("git", ["archive", "--format=tar", main, "scripts"], { cwd: root, maxBuffer: MAX, stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("tar", ["-xf", "-", "-C", dir], { input: tar, stdio: ["pipe", "ignore", "pipe"] });
    const judge = (id, name, script) => {
      const start = performance.now();
      const ran = spawnSync(process.execPath, [join(dir, "scripts", script), "check", "--root", root, "--base", main, "--head", sha], { cwd: root, encoding: "utf8", maxBuffer: MAX });
      // The lines between these marks can hold a pull request's words; on a runner they must not read as commands.
      const said = `${ran.stdout ?? ""}${ran.stderr ?? ""}`.split("\n").filter(line => line !== "" && !/^::(?!error)/.test(line)).join("\n");
      // Each says what it found, even when that is nothing: silence means it didn't judge.
      return { part: { id, name }, code: said === "" ? 1 : ran.status ?? 1, tail: said || String(ran.error ?? "It said nothing, so it didn't judge this commit."), seconds: Math.round((performance.now() - start) / 1000) };
    };
    const guards = judge("guards", "guard checks", "guard-checks.mjs");
    const gates = judge("gates", "gate changes", "gate-changes.mjs");
    const problems = namesProblems(root, { sha, main, words });
    return [guards, gates,
      { part: { id: "names", name: "private names" }, code: problems.length > 0 ? 1 : 0, tail: [...problems.slice(0, 20), ...problems.length > 20 ? [`And ${problems.length - 20} more.`] : [], "Take each out, then squash: every commit you push stays public."].join("\n"), seconds: 0 }];
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The answer in words, the first line starting with OK or FAIL. */
export function commitNote(root, options) {
  const bad = judgeCommit(root, options).filter(one => one.code !== 0), id = options.sha.slice(0, 9);
  if (bad.length === 0) return [`OK ${id} passes guard checks, gate changes and private names, by main's own rules.`];
  return [`FAIL ${id}: ${bad.map(one => one.part.name).join(", ")}.`, ...bad.flatMap(one => one.tail.split("\n").map(line => `    ${line}`))];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
    try { git(root, "fetch", "--quiet", "origin", "main"); } catch { console.log("origin couldn't be reached. Comparing with the main you have."); }
    const sha = git(root, "rev-parse", "--verify", "--end-of-options", `${process.argv[2] ?? "HEAD"}^{commit}`).trim();
    const lines = commitNote(root, { sha });
    console.log(lines.join("\n"));
    process.exitCode = lines[0].startsWith("OK") ? 0 : 1;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}
