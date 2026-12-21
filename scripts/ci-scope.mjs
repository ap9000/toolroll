#!/usr/bin/env node
/**
 * Whether a pull request's area lanes and macOS/journey lanes run (docs/plans/test-matrix.md):
 *
 *   node <trusted copy>/scripts/ci-scope.mjs decide --event <event> --head-ref <branch> --base <sha> --head <sha> --root <checkout>
 *
 * prints `areas=run`, `areas=docs-only`, or `areas=web-only` (for $GITHUB_OUTPUT) and says why on stderr.
 * - `docs-only`: a pull request, from a branch not named release-*, whose diff from the merge base to the head only
 *   adds or modifies Markdown files under docs/, CHANGELOG.md or README.md.
 * - `web-only`: a pull request, from a branch not named release-*, whose diff only adds or modifies browser UI files
 *   under src/browser/ (optionally alongside docsPath files). Skips native/OS/git/macOS lanes while keeping Linux unit
 *   tests and Playwright journeys running.
 * A rename, copy, deletion, type change or unmerged entry, any other file, an empty diff, or a diff that can't be read
 * whole runs every lane. The lanes it spares report as skipped, which main's protection accepts for a merge and the
 * release gate never accepts (src/release.ts prChecksVerdict): a release needs every lane executed on its exact head.
 * Also prints release_files=true|false: a pull request (release-* branches included) whose diff from the merge base to
 *   the head only modifies package.json, package-lock.json or CHANGELOG.md, and package.json and package-lock.json
 *   changed only their version fields (a dependency or script edit there runs macOS). ci.yml leaves the macOS engine build and the
 *   macOS shards of such a pull request out; its required macOS join still runs and concludes success.
 *
 * Trust: ci.yml runs the trusted base revision's copy of this file, as it does the shard verifier. Git runs with no
 * system or global config, no hooks, no external diff or text conversion.
 */
import { readGit } from "./deploy-git.mjs";

const SHA = /^[0-9a-f]{40}$/;

/** A path documentation-only may touch: a Markdown file under docs/ (any depth), CHANGELOG.md or README.md. */
export function docsPath(path) {
  if (typeof path !== "string" || path === "") return false;
  const parts = path.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..")) return false;
  if (parts.length === 1) return path === "CHANGELOG.md" || path === "README.md";
  return parts[0] === "docs" && path.endsWith(".md");
}

/** A path web-only may touch: browser UI files under src/browser/ (any depth), or any docsPath. */
function webPath(path) {
  if (docsPath(path)) return true;
  if (typeof path !== "string" || path === "") return false;
  const parts = path.split("/");
  if (parts.some(part => part === "" || part === "." || part === "..")) return false;
  return parts.length >= 3 && parts[0] === "src" && parts[1] === "browser";
}

/**
 * `git diff --name-status -z` output as entries, or null when it isn't exactly that shape: a status (A, C, D, M, R, T,
 * U, X or B, a score after R and C) and its path, two paths for a rename or a copy.
 */
export function parseNameStatus(raw) {
  if (typeof raw !== "string") return null;
  if (raw === "") return [];
  if (!raw.endsWith("\0")) return null;
  const words = raw.slice(0, -1).split("\0");
  const entries = [];
  for (let at = 0; at < words.length;) {
    const status = words[at++];
    if (!/^(?:[ADMTUXB]|[RC]\d{1,3})$/.test(status)) return null;
    const count = /^[RC]/.test(status) ? 2 : 1;
    const paths = words.slice(at, at + count);
    if (paths.length !== count || paths.some(path => path === "")) return null;
    at += count;
    entries.push({ status: status[0], paths });
  }
  return entries;
}

/** Whether the area lanes run, and why. `entries` is parseNameStatus's answer (null: the diff couldn't be read). */
export function areaLanes({ event, headRef, entries }) {
  if (event !== "pull_request") return { run: true, areas: "run", why: `a ${String(event)} run tests everything` };
  if (typeof headRef !== "string" || headRef === "" || headRef.startsWith("release-")) return { run: true, areas: "run", why: "a release candidate's branch runs every lane" };
  if (!Array.isArray(entries)) return { run: true, areas: "run", why: "the diff couldn't be read whole" };
  if (entries.length === 0) return { run: true, areas: "run", why: "the diff is empty" };
  let allDocs = true;
  for (const entry of entries) {
    if (entry.status !== "A" && entry.status !== "M") return { run: true, areas: "run", why: `${entry.paths.join(" → ")} was ${{ D: "deleted", R: "renamed", C: "copied", T: "changed in type" }[entry.status] ?? "changed"}` };
    for (const path of entry.paths) {
      if (!docsPath(path)) allDocs = false;
      if (!webPath(path)) return { run: true, areas: "run", why: `${path} isn't documentation or browser UI` };
    }
  }
  if (allDocs) return { run: false, areas: "docs-only", why: `${entries.length} documentation file${entries.length === 1 ? "" : "s"} only` };
  return { run: false, areas: "web-only", why: `${entries.length} web/browser UI file${entries.length === 1 ? "" : "s"} only` };
}

/** Stands in for contents when only the file names are being judged: both files read as unchanged. */
const UNREAD_AS_UNCHANGED = Object.freeze({ "package.json": { before: "{}", after: "{}" }, "package-lock.json": { before: "{}", after: "{}" } });
/** The files a version/changelog-only release pull request may modify. */
const RELEASE_FILES = Object.freeze(["package.json", "package-lock.json", "CHANGELOG.md"]);

/** JSON text as a value with `drop` applied to a copy, or null when it isn't a JSON object. */
function parsedWithout(text, drop) {
  if (typeof text !== "string") return null;
  try {
    const value = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    drop(value);
    return JSON.stringify(sorted(value));
  } catch { return null; }
}
/** Key order isn't content: compare objects with their keys sorted, at every depth. */
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sorted(value[key])]));
}

/**
 * Whether one modified release file changed nothing but version fields. `contents` maps a path to its
 * { before, after } text at the merge base and the head. CHANGELOG.md may change freely. package.json may change
 * only its top-level "version"; package-lock.json only its top-level "version" and its root package's
 * (packages[""].version). Anything unreadable, unparsable, or changed elsewhere is not version-only.
 */
function versionOnly(path, contents) {
  if (path === "CHANGELOG.md") return { ok: true };
  const pair = contents !== null && typeof contents === "object" ? contents[path] : undefined;
  if (pair === undefined || pair === null) return { ok: false, why: `${path}'s contents couldn't be read` };
  const dropPackage = value => { delete value.version; };
  const dropLock = value => {
    delete value.version;
    const root = value.packages?.[""];
    if (root !== null && typeof root === "object" && !Array.isArray(root)) delete root.version;
  };
  const drop = path === "package.json" ? dropPackage : dropLock;
  const before = parsedWithout(pair.before, drop), after = parsedWithout(pair.after, drop);
  if (before === null || after === null) return { ok: false, why: `${path} couldn't be parsed as a JSON object` };
  return before === after ? { ok: true } : { ok: false, why: `${path} changed more than its version` };
}

/**
 * Whether a pull request only modifies release files, and only their version fields (a version bump and its
 * changelog), and why. `entries` is parseNameStatus's answer (null: the diff couldn't be read). `contents` maps
 * package.json and package-lock.json to their { before, after } text. Fails closed: only in-place modifications of
 * those files, and only version-only changes inside package.json and package-lock.json, count.
 */
/** @param {{ event: string, entries: { status: string, paths: string[] }[] | null, contents?: Record<string, { before: string, after: string } | null> | null }} input */
export function releaseFilesOnly({ event, entries, contents = null }) {
  if (event !== "pull_request") return { only: false, why: `a ${String(event)} run tests everything` };
  if (!Array.isArray(entries)) return { only: false, why: "the diff couldn't be read whole" };
  if (entries.length === 0) return { only: false, why: "the diff is empty" };
  for (const entry of entries) {
    if (entry.status !== "M") return { only: false, why: `${entry.paths.join(" -> ")} was not modified in place` };
    for (const path of entry.paths) {
      if (!RELEASE_FILES.includes(path)) return { only: false, why: `${path} isn't a release file` };
      const version = versionOnly(path, contents);
      if (!version.ok) return { only: false, why: version.why };
    }
  }
  return { only: true, why: `${entries.length} release file(s) modified only, and only their version fields` };
}

/**
 * The before/after text of package.json and package-lock.json between the merge base of `base` and `head`, and the
 * head, or null when git can't give them. Only meaningful for paths the diff modified in place.
 */
export function releaseContents(root, base, head) {
  if (!SHA.test(base ?? "") || !SHA.test(head ?? "")) return null;
  try {
    const git = args => readGit(["-C", root], args, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    const from = git(["merge-base", base, head]).trim();
    if (!SHA.test(from)) return null;
    const contents = {};
    for (const path of ["package.json", "package-lock.json"]) {
      try { contents[path] = { before: git(["show", `${from}:${path}`]), after: git(["show", `${head}:${path}`]) }; }
      catch { contents[path] = null; }
    }
    return contents;
  } catch { return null; }
}

/** The pull request's changes from its merge base to its head, or null when git can't give them whole. */
export function diffEntries(root, base, head) {
  if (!SHA.test(base ?? "") || !SHA.test(head ?? "")) return null;
  try {
    const git = args => readGit(["-C", root], args, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    const from = git(["merge-base", base, head]).trim();
    if (!SHA.test(from)) return null;
    return parseNameStatus(git(["diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", "--find-renames", "--find-copies-harder", "--name-status", "-z", from, head, "--"]));
  } catch { return null; }
}

const flag = (args, name) => { const at = args.indexOf(`--${name}`); return at === -1 ? undefined : args[at + 1]; };

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const [command, ...args] = process.argv.slice(2);
  if (command !== "decide") { console.error("usage: ci-scope.mjs decide --event <event> --head-ref <branch> --base <sha> --head <sha> --root <checkout>"); process.exit(2); }
  const event = flag(args, "event"), headRef = flag(args, "head-ref") ?? "";
  // Only a pull request's diff is read; anything else runs everything before git is asked.
  const root = flag(args, "root") ?? ".", base = flag(args, "base"), head = flag(args, "head");
  const entries = event === "pull_request" && !headRef.startsWith("release-") ? diffEntries(root, base, head) : [];
  const verdict = areaLanes({ event, headRef, entries });
  console.error(`ci-scope: ${verdict.areas} (${verdict.why})`);
  console.log(`areas=${verdict.areas}`);
  // Release branches count here, so their diff is read even though the area lanes always run for them.
  const releaseEntries = event === "pull_request" ? (headRef.startsWith("release-") ? diffEntries(root, base, head) : entries) : [];
  // Contents are read only when the file names already qualify, so an ordinary pull request costs no extra git reads.
  const named = releaseFilesOnly({ event, entries: releaseEntries, contents: UNREAD_AS_UNCHANGED });
  const release = named.only ? releaseFilesOnly({ event, entries: releaseEntries, contents: releaseContents(root, base, head) }) : named;
  console.error(`ci-scope: release_files=${release.only} (${release.why})`);
  console.log(`release_files=${release.only}`);
}
