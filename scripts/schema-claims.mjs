#!/usr/bin/env node
/** Advisory schema version claims reader.
 * node scripts/schema-claims.mjs [--root <checkout>] [--main <ref>]
 * Reads main's SCHEMA_VERSION and every unmerged local or origin branch whose
 * main...branch diff of src/store.ts adds a newer SCHEMA_VERSION, then prints
 * one line naming the next free version. Read-only and advisory. Exits 1, after
 * printing that line, when any candidate branch could not be read.
 * Defaults --main to origin/main when present, else main (fetch origin first,
 * or pass --main main to compare against a local main ahead of origin).
 */
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { gitExecutable, lazyFetchFlagSupported, readGit, SAFE_GIT_BASE } from "./deploy-git.mjs";
import { addedLines, schemaVersionLocation, schemaVersionOf } from "./guard-checks.mjs";

const STORE_PATH = "src/store.ts";
const GREP_CHUNK = 200;

function hardenedEnv() {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    LC_ALL: "C",
  };
}

function fencedGit(root, args) {
  const env = hardenedEnv();
  const git = gitExecutable(env);
  const lazy = lazyFetchFlagSupported(git) ? ["--no-lazy-fetch"] : [];
  const ran = spawnSync(git, [...lazy, ...SAFE_GIT_BASE, "-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 60_000,
    stdio: ["ignore", "pipe", "pipe"],
    env,
  });
  if (ran.status !== 0) {
    const detail = String(ran.stderr ?? ran.error ?? "").trim().slice(0, 300);
    throw Error(`git ${args.find(one => !one.startsWith("-") && !one.includes("=")) ?? ""} failed: ${detail}`);
  }
  return ran.stdout;
}

function defaultGit(root) {
  // Outside a build fence, readGit uses deploy-git.mjs's isolated view in ~/.toolroll/git-views.
  // Inside a Toolroll build fence, agentFence denies ~/.toolroll/git-views (EPERM/EACCES), so
  // this advisory read-only helper falls back to SAFE_GIT_BASE with the same hardened env.
  let useFenced = false;
  return args => {
    if (useFenced) return fencedGit(root, args);
    try {
      return readGit(["-C", root], args, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
    } catch (error) {
      if ((error?.code === "EPERM" || error?.code === "EACCES") && String(error?.path ?? "").includes(".toolroll")) {
        useFenced = true;
        return fencedGit(root, args);
      }
      throw error;
    }
  };
}

/** Pure claims aggregation over branch snapshots whose main...branch diff touched src/store.ts.
 * @param {number} mainVersion
 * @param {{ name: string, after: string, diff: string }[]} branches
 * @param {string[]} [unreadable] branches whose store could not be read; they may hold a claim
 */
export function collectSchemaClaims(mainVersion, branches, unreadable = []) {
  if (!Number.isSafeInteger(mainVersion) || mainVersion <= 0) throw Error("mainVersion must be a positive integer");
  const byVersion = new Map();
  for (const branch of branches) {
    const entry = schemaVersionLocation(branch.after);
    if (entry === null || entry.version <= mainVersion) continue;
    if (!addedLines(branch.diff).has(entry.line)) continue;
    let names = byVersion.get(entry.version);
    if (!names) { names = new Set(); byVersion.set(entry.version, names); }
    names.add(branch.name);
  }
  const claims = [...byVersion.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([version, names]) => ({ version, branches: [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)) }));
  const highest = claims.reduce((max, one) => Math.max(max, one.version), mainVersion);
  const result = { mainVersion, claims, nextFree: highest + 1 };
  if (unreadable.length > 0) result.unreadable = [...new Set(unreadable)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return result;
}

/** Format claims as one advisory line with every untrusted branch name JSON-quoted.
 * Unreadable branches are named in a trailing warning, because the suggested version may already be theirs.
 * @param {{ mainVersion: number, claims: { version: number, branches: string[] }[], nextFree: number, unreadable?: string[] }} result
 */
export function formatSchemaClaims(result) {
  const quoted = names => names.map(name => JSON.stringify(name)).join(", ");
  const warning = result.unreadable?.length
    ? `; warning: could not read ${result.unreadable.length === 1 ? "branch" : "branches"} ${quoted(result.unreadable)}, so v${result.nextFree} may already be claimed`
    : "";
  if (result.claims.length === 0) {
    return `main is at v${result.mainVersion}; no open branches claim a newer version; take v${result.nextFree}${warning}`;
  }
  const parts = result.claims.map(one => `v${one.version} (${quoted(one.branches)})`);
  return `main is at v${result.mainVersion}; open branches claim ${parts.join(", ")}; take v${result.nextFree}${warning}`;
}

const SHA_RE = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

/** Read main's SCHEMA_VERSION and open-branch claims through an injectable git boundary.
 * @param {string} [root]
 * @param {string} [mainRef]
 * @param {(args: string[]) => string} [git]
 */
export function readSchemaClaims(root = ".", mainRef, git = defaultGit(root)) {
  let resolvedRef = mainRef;
  let mainSha = "";
  if (mainRef === undefined) {
    let originSha = "";
    try {
      originSha = git(["rev-parse", "--verify", "--end-of-options", "origin/main^{commit}"]).trim();
    } catch {
      originSha = "";
    }
    if (SHA_RE.test(originSha)) {
      resolvedRef = "origin/main";
      mainSha = originSha;
    } else {
      resolvedRef = "main";
      mainSha = git(["rev-parse", "--verify", "--end-of-options", "main^{commit}"]).trim();
    }
  } else {
    if (typeof mainRef !== "string" || mainRef === "" || mainRef.startsWith("-")) {
      throw Error(`invalid --main ref: ${JSON.stringify(mainRef)}`);
    }
    mainSha = git(["rev-parse", "--verify", "--end-of-options", `${mainRef}^{commit}`]).trim();
  }
  if (!SHA_RE.test(mainSha)) {
    throw Error(`cannot resolve ${JSON.stringify(resolvedRef)} to a commit`);
  }
  const exists = (rev, path) => git(["--literal-pathspecs", "ls-tree", "-z", "--name-only", rev, "--", path]) !== "";
  if (!exists(mainSha, STORE_PATH)) throw Error(`${STORE_PATH} not found on ${JSON.stringify(resolvedRef)}`);
  const mainVersion = schemaVersionOf(git(["show", "--no-textconv", `${mainSha}:${STORE_PATH}`]));
  if (mainVersion === null) throw Error(`cannot read SCHEMA_VERSION from ${STORE_PATH} on ${JSON.stringify(resolvedRef)}`);

  const rawRefs = git(["for-each-ref", `--no-merged=${mainSha}`, "--format=%(refname)\t%(objectname)", "refs/heads", "refs/remotes/origin"]);
  const localByName = new Map();
  const remoteEntries = [];
  for (const line of rawRefs.split("\n")) {
    if (!line) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const ref = line.slice(0, tab), sha = line.slice(tab + 1).trim();
    if (!SHA_RE.test(sha) || sha === mainSha) continue;
    if (ref.startsWith("refs/heads/")) localByName.set(ref.slice("refs/heads/".length), sha);
    else if (ref.startsWith("refs/remotes/origin/") && ref !== "refs/remotes/origin/HEAD") {
      remoteEntries.push([ref.slice("refs/remotes/".length), ref.slice("refs/remotes/origin/".length), sha]);
    }
  }

  const shaToNames = new Map();
  const addRef = (name, sha) => {
    let list = shaToNames.get(sha);
    if (!list) { list = []; shaToNames.set(sha, list); }
    list.push(name);
  };
  for (const [name, sha] of localByName) addRef(name, sha);
  for (const [display, shortName, sha] of remoteEntries) {
    if (localByName.get(shortName) === sha) continue;
    addRef(display, sha);
  }
  if (shaToNames.size === 0) return collectSchemaClaims(mainVersion, []);

  const uniqueShas = [...shaToNames.keys()];
  const candidateShas = new Set();
  for (let i = 0; i < uniqueShas.length; i += GREP_CHUNK) {
    const chunk = uniqueShas.slice(i, i + GREP_CHUNK);
    let out = "";
    try {
      out = git(["grep", "-F", "export const SCHEMA_VERSION", ...chunk, "--", STORE_PATH]);
    } catch {
      // The boundary gives no exit status: a throw is either "no match" or a real failure
      // (timeout, unreadable object). Never drop the chunk; check every branch in it below.
      for (const sha of chunk) candidateShas.add(sha);
      continue;
    }
    for (const line of out.split("\n")) {
      if (!line) continue;
      const marker = `:${STORE_PATH}:`;
      const sep = line.indexOf(marker);
      if (sep < 0) continue;
      const sha = line.slice(0, sep), text = line.slice(sep + marker.length);
      if (!shaToNames.has(sha)) continue;
      const parsed = schemaVersionOf(text);
      if (parsed === null || parsed > mainVersion) candidateShas.add(sha);
    }
  }

  const branches = [];
  const unreadable = [];
  for (const sha of candidateShas) {
    const names = shaToNames.get(sha) ?? [];
    let diff = "";
    try {
      diff = git(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--ignore-submodules=all", "--no-renames", "--unified=0", `${mainSha}...${sha}`, "--", STORE_PATH]);
    } catch {
      unreadable.push(...names);
      continue;
    }
    // No change, or the branch deletes the store: no claim.
    if (diff === "" || /^deleted file mode /m.test(diff) || /^\+\+\+ \/dev\/null$/m.test(diff)) continue;
    let after = "";
    try {
      after = git(["show", "--no-textconv", `${sha}:${STORE_PATH}`]);
    } catch {
      unreadable.push(...names);
      continue;
    }
    for (const name of names) branches.push({ name, after, diff });
  }
  return collectSchemaClaims(mainVersion, branches, unreadable);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  let root = ".", mainRef;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--root" && i + 1 < args.length) root = args[++i];
    else if (args[i] === "--main" && i + 1 < args.length) mainRef = args[++i];
    else {
      process.stderr.write("usage: schema-claims.mjs [--root <checkout>] [--main <ref>]\n");
      process.exit(2);
    }
  }
  try {
    const result = readSchemaClaims(root, mainRef);
    process.stdout.write(`${formatSchemaClaims(result)}\n`);
    if (result.unreadable?.length) {
      process.stderr.write(`schema-claims: could not read ${STORE_PATH} on ${result.unreadable.length} open branch(es); the suggested version may already be claimed\n`);
      process.exitCode = 1;
    }
  } catch (error) {
    process.stderr.write(`schema-claims: ${String(error?.message ?? error).slice(0, 300)}\n`);
    process.exit(1);
  }
}
