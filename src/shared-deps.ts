/**
 * Shared dependencies: one installed node_modules per (project, lockfile, setup, node) under the state folder
 * (`deps/<key>`), linked into each new checkout instead of a fresh `npm ci` there. Measured Oct 2: a checkout of
 * Toolroll is 20,500 files and 18,066 of them were its own node_modules; forty checkouts created and deleted ~800k
 * files, most of the churn behind a bloated fseventsd, and each install cost time.
 *
 * The first checkout with a new key runs the approved setup itself; its node_modules then moves (one rename, same
 * volume) into `deps/<key>`, is made read-only, and is linked back. Later checkouts link it: symlinks, else an
 * APFS/reflink clone, else the plain setup as before. A linked node_modules is a real folder holding one symlink per
 * top-level entry (a few hundred files, not tens of thousands), so caches tools write there stay the checkout's own.
 * Only a setup that installs and does nothing else is shared (`npm ci`, `npm install`): skipping any other command
 * would skip its other effects.
 *
 * The link is read-only to the build. A checkout whose package.json or lockfile no longer matches the copy it links
 * gets its own install (the link goes, the approved setup runs there) and the shared copy is never touched; a copy
 * whose installed tree changed anyway is retired, never linked again. `toolroll storage clean` removes a copy no
 * checkout links or matches; the plane's daily storage sweep removes one no checkout has used for a week.
 */
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { closeSync, constants as fsConstants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { markNeverIndex } from "./never-index.js";
import { withoutLeadTokenEnv } from "./names.js";
import { QUARANTINE_NOTE, quarantine, quarantineEntries, claimQuarantine, releaseQuarantine, restoreQuarantine, deleteQuarantine, type Quarantine } from "./sweep-quarantine.js";

export const DEPS_FOLDER = "deps";
const READY = "ready.json";
const RETIRED = "retired";
/** In a linked node_modules: the shared copy it links. */
const LINK_NOTE = ".toolroll-shared";
const NODE_MODULES = "node_modules";
/** A copy linked or made this recently is never removed by a clean-up: a lease may be about to link it. */
export const SHARED_GRACE_MS = 60 * 60_000;
/** The daily storage sweep removes a copy no checkout uses and none has linked for this long. */
export const SHARED_UNUSED_MS = 7 * 24 * 60 * 60_000;
/** A half-made copy (a crash mid-promotion) is debris after this long. */
const PARTIAL_STALE_MS = 24 * 60 * 60_000;

export type SharedCopy = {
  key: string;
  /** The copy's folder, holding node_modules and ready.json. */
  dir: string;
  repo: string;
  /** sha256 of the lockfile and package.json, excluding the project's own version (raw bytes in old copies). */
  lock: string;
  node: string;
  createdAt: string;
  /** Last linked (ready.json's modification time). */
  usedAt: string;
  /** Its installed tree changed after it was made: never linked again. */
  retired: boolean;
};

type Ready = { version: 1; repo: string; key: string; lock: string; node: string; setup: string; tree: string | null; manifest?: string | null; createdAt: string };

export type DepsLinkMode = "link" | "cow" | "hardlink-ro";

export function sharedDepsRoot(databaseFile: string): string {
  return join(dirname(databaseFile), DEPS_FOLDER);
}

/** A setup whose whole effect is node_modules: `npm ci` or `npm install`, with plain flags only. */
export function installsOnly(command: string): boolean {
  return /^\s*npm\s+(?:ci|install|i)(?:\s+--?[A-Za-z][\w-]*(?:=[\w.@/:+-]+)?)*\s*$/.test(command);
}

/**
 * The checkout's dependency identity: its npm lockfile and package.json, hashed together without the root
 * package's own version, as in release-check.mjs versionOnly(). null when either JSON file is invalid, there is no
 * lockfile, or the lockfile links local folders (workspaces, `file:`), whose links would point into the shared
 * folder instead of the checkout.
 */
export function lockDigest(checkout: string): string | null {
  return dependencyInputs(checkout)?.digest ?? null;
}

type DependencyInputs = { lock: string; manifest: string; digest: string };
const digestPair = (lock: string, manifest: string): string => createHash("sha256").update(lock).update("\u0000").update(manifest).digest("hex");

function dependencyInputs(checkout: string): DependencyInputs | null {
  let lock: string | null = null;
  for (const name of ["npm-shrinkwrap.json", "package-lock.json"]) {
    try { lock = readFileSync(join(checkout, name), "utf8"); break; } catch { lock = null; }
  }
  if (lock === null) return null;
  try {
    const manifest = readFileSync(join(checkout, "package.json"), "utf8");
    const normalized = (text: string, isLock: boolean): string => {
      const json = JSON.parse(text);
      if (json === null || typeof json !== "object" || Array.isArray(json)) throw Error("not an object");
      delete json.version;
      if (isLock && json.packages?.[""] !== undefined) delete json.packages[""].version;
      return JSON.stringify(json);
    };
    if (/"link"\s*:\s*true/.test(lock)) return null;
    return { lock, manifest, digest: digestPair(normalized(lock, true), normalized(manifest, false)) };
  } catch { return null; }
}

/** Replace only root version values, preserving every other byte for comparison with a pre-normalization hash.
 * The caller already parsed the JSON. Token offsets let compact and indented files keep their original layout. */
function withRootVersion(text: string, version: string, isLock: boolean): string {
  const tokens = [...text.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,]+/g)];
  let cursor = 0;
  const edits: { start: number; end: number }[] = [];
  const value = (path: string[]): void => {
    const start = tokens[cursor++]!;
    if (start[0] === "{") {
      while (tokens[cursor]![0] !== "}") {
        const key = JSON.parse(tokens[cursor++]![0]) as string;
        cursor++; // colon
        value([...path, key]);
        if (tokens[cursor]![0] === ",") cursor++;
      }
      cursor++;
    } else if (start[0] === "[") {
      let index = 0;
      while (tokens[cursor]![0] !== "]") {
        value([...path, String(index++)]);
        if (tokens[cursor]![0] === ",") cursor++;
      }
      cursor++;
    }
    if ((path.length === 1 && path[0] === "version") ||
        (isLock && path.length === 3 && path[0] === "packages" && path[1] === "" && path[2] === "version")) {
      const end = tokens[cursor - 1]!;
      edits.push({ start: start.index!, end: end.index! + end[0].length });
    }
  };
  value([]);
  for (const edit of edits.sort((a, b) => b.start - a.start)) text = text.slice(0, edit.start) + JSON.stringify(version) + text.slice(edit.end);
  return text;
}

/** Old copies did not save the manifests. npm's hidden lock records their root version; reconstruct only those
 * version fields and require the exact old raw digest. Never infer equality from the installed packages alone. */
function matchesInputs(dir: string, ready: Ready, inputs: DependencyInputs): boolean {
  if (ready.lock === inputs.digest || ready.lock === digestPair(inputs.lock, inputs.manifest)) return true;
  try {
    const version: unknown = JSON.parse(readFileSync(join(dir, NODE_MODULES, ".package-lock.json"), "utf8")).version;
    return typeof version === "string" && ready.lock === digestPair(withRootVersion(inputs.lock, version, true), withRootVersion(inputs.manifest, version, false));
  } catch { return false; }
}

const nodeSeen = new Map<string, string | null>();
/** The node a setup on this PATH would install with: version, platform and architecture (native modules differ). */
export function nodeIdentity(path = process.env["PATH"] ?? ""): string | null {
  if (nodeSeen.has(path)) return nodeSeen.get(path)!;
  const found = spawnSync("node", ["-p", "process.version + ' ' + process.platform + ' ' + process.arch"], {
    encoding: "utf8", timeout: 15_000, env: { PATH: path, HOME: process.env["HOME"] ?? "" }, shell: process.platform === "win32",
  });
  const identity = found.status === 0 && /^v\d+\.\d+\.\d+ \S+ \S+$/.test(found.stdout.trim()) ? found.stdout.trim() : null;
  nodeSeen.set(path, identity);
  return identity;
}

export function depsKey(repo: string, setupDigest: string, lock: string, node: string): string {
  return createHash("sha256").update([repo, setupDigest, lock, node].join("\u0000"), "utf8").digest("hex").slice(0, 24);
}

/** What a checkout would share: its key and the facts behind it, or null when it can't share. */
export function sharingFor(args: { repo: string; worktree: string; setup: { command: string; digest: string }; root?: string }): { key: string; lock: string; node: string } | null {
  if (!installsOnly(args.setup.command)) return null;
  const inputs = dependencyInputs(args.worktree);
  if (inputs === null) return null;
  const lock = inputs.digest;
  const node = nodeIdentity();
  if (node === null) return null;
  const key = depsKey(args.repo, args.setup.digest, lock, node);
  if (args.root !== undefined) {
    let names: string[] = [];
    try { names = readdirSync(args.root).filter(name => /^[0-9a-f]{24}$/.test(name)); } catch { /* no copies yet */ }
    // Keep a currently linked copy first. Reusing its old directory preserves every existing checkout's links.
    for (const name of new Set([linkedKey(args.worktree, args.root), key, ...names])) {
      if (name === null) continue;
      const dir = join(args.root, name);
      const ready = readReady(dir);
      if (ready?.repo === args.repo && ready.setup === args.setup.digest && ready.node === node &&
          readyCopy(args.root, name) !== null && matchesInputs(dir, ready, inputs)) return { key: name, lock, node };
    }
  }
  return { key, lock, node };
}

function readReady(dir: string): Ready | null {
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(join(dir, READY), flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024) return null;
    const parsed = JSON.parse(readFileSync(fd, "utf8")) as Ready;
    return parsed.version === 1 && typeof parsed.key === "string" && typeof parsed.lock === "string" ? parsed : null;
  } catch { return null; }
  finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** npm's record of what it installed: changes when anything installs or removes a package in the tree. */
function treeDigest(nodeModules: string): string | null {
  try { return createHash("sha256").update(readFileSync(join(nodeModules, ".package-lock.json"))).digest("hex"); } catch { return null; }
}

function insideReal(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const MANIFEST_HEADER = "toolroll-manifest-v2\0";
const HASH_CHUNK_BYTES = 64 * 1024;
const MAX_MANIFEST_DEPTH = 128;

function hashRegularFile(fullPath: string, relPath: string, hash: ReturnType<typeof createHash>, buf: Buffer): boolean {
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(fullPath, flags);
    const st = fstatSync(fd);
    if (!st.isFile()) return false;
    const execBit = (st.mode & 0o111) !== 0 ? "x" : "-";
    hash.update(`F\0${relPath}\0${st.size}\0${execBit}\0`);
    let total = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      hash.update(buf.subarray(0, n));
    }
    if (total !== st.size) return false;
    hash.update("\0");
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

function treeManifestDigest(rootDir: string, options: { skipRootNames?: ReadonlySet<string> } = {}): string | null {
  let rootReal: string;
  try {
    const st = lstatSync(rootDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    rootReal = realpathSync(rootDir);
  } catch { return null; }
  const hash = createHash("sha256");
  hash.update(MANIFEST_HEADER);
  const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  const skipRoot = options.skipRootNames;

  const walk = (absDir: string, realDir: string, relDir: string, depth: number): boolean => {
    if (depth > MAX_MANIFEST_DEPTH) return false;
    let entries: string[];
    try { entries = readdirSync(absDir).sort(); } catch { return false; }
    for (const name of entries) {
      const full = join(absDir, name);
      let st: ReturnType<typeof lstatSync>;
      try { st = lstatSync(full); } catch { return false; }
      if (relDir === "" && name === ".metadata_never_index" && st.isFile() && st.size === 0) continue;
      if (relDir === "" && skipRoot?.has(name) === true) continue;
      const rel = relDir === "" ? name : `${relDir}/${name}`;
      if (st.isSymbolicLink()) {
        let rawLink: string;
        let targetReal: string;
        try {
          rawLink = readlinkSync(full);
          targetReal = realpathSync(full);
        } catch { return false; }
        // Both direct lexical target and resolved real path must stay strictly inside `rootReal`
        // (rejects direct escapes, absolute escapes, dangling links, and bounce-back chains).
        const directTarget = resolve(realDir, rawLink);
        if (!insideReal(directTarget, rootReal) || !insideReal(targetReal, rootReal)) return false;
        hash.update(`L\0${rel}\0${rawLink}\0`);
      } else if (st.isDirectory()) {
        hash.update(`D\0${rel}\0`);
        if (!walk(full, join(realDir, name), rel, depth + 1)) return false;
      } else if (st.isFile()) {
        if (!hashRegularFile(full, rel, hash, buf)) return false;
      } else {
        return false;
      }
    }
    return true;
  };

  return walk(rootDir, rootReal, "", 0) ? hash.digest("hex") : null;
}

/**
 * Recursive integrity manifest of a verified shared `node_modules`: walks the entire tree in deterministic sorted
 * order, hashing every directory name, regular file's bytes and executable bit (`O_NOFOLLOW`), and every symlink's
 * raw target while refusing any symlink anywhere in the tree that escapes `node_modules` (or any special file).
 * Returns null if `nodeModules` is missing, is a symlink, cannot be read, or contains an escaping link.
 */
export function manifestDigest(nodeModules: string): string | null {
  return treeManifestDigest(nodeModules);
}

/** The shared node_modules for a key, when one is ready and unchanged since it was made. Legacy copies without a
 * verified recursive manifest, and any copy whose manifest or tree changed, are retired and refused. */
export function readyCopy(root: string, key: string): string | null {
  if (!/^[0-9a-f]{24}$/.test(key)) return null;
  const dir = join(root, key);
  if (existsSync(join(dir, QUARANTINE_NOTE))) return null;
  const ready = readReady(dir);
  const modules = join(dir, NODE_MODULES);
  if (ready === null || ready.key !== key || existsSync(join(dir, RETIRED)) || !existsSync(modules)) return null;
  try {
    const st = lstatSync(modules);
    if (!st.isDirectory() || st.isSymbolicLink()) { retire(dir); return null; }
  } catch { return null; }
  if (ready.tree !== treeDigest(modules)) { retire(dir); return null; }
  if (typeof ready.manifest !== "string" || !SHA256_HEX_RE.test(ready.manifest)) { retire(dir); return null; }
  if (manifestDigest(modules) !== ready.manifest) { retire(dir); return null; }
  return modules;
}

/**
 * Take a changed copy out of use. It stays where it is, so a checkout still linking it keeps working; no new
 * checkout links it, and a clean-up removes it once nothing links it.
 */
function retire(dir: string): void {
  try { writeFileSync(join(dir, RETIRED), `${new Date().toISOString()}\n`, "utf8"); } catch { /* the next look retires it */ }
}

/**
 * The shared copy a checkout's node_modules links, or null (none, or its own install). A linked node_modules is a
 * small real folder: one link per top-level entry of the shared copy and a note naming it. Tools that write a cache
 * there (`node_modules/.vite`, `.cache`) write into the checkout's own folder, never the shared copy.
 */
export function linkedKey(worktree: string, root: string): string | null {
  let target: string;
  try { target = resolve(readFileSync(join(worktree, NODE_MODULES, LINK_NOTE), "utf8").trim()); } catch { return null; }
  const inside = relative(resolve(root), target);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) return null;
  const [key, folder, ...rest] = inside.split(/[\\/]/);
  return key !== undefined && folder === NODE_MODULES && rest.length === 0 ? key : null;
}

/** Remove a checkout's linked node_modules (its links and caches, never what they point to). True when there was one. */
export function detachShared(worktree: string, root: string): boolean {
  if (linkedKey(worktree, root) === null) return false;
  // rm removes a link itself; it never follows one into the shared copy.
  rmSync(join(worktree, NODE_MODULES), { recursive: true, force: true });
  return true;
}

function writable(path: string, on: boolean): void {
  if (process.platform === "win32") return;
  spawnSync("chmod", ["-R", on ? "u+w" : "a-w", path], { timeout: 120_000, env: withoutLeadTokenEnv(process.env) });
}

function cloneDirectoryCoW(src: string, dst: string, allowFullCopyFallback = false): "cow" | "copy" | null {
  const reflink = process.platform === "darwin"
    ? spawnSync("cp", ["-c", "-R", src, dst], { timeout: 600_000, env: withoutLeadTokenEnv(process.env) })
    : process.platform === "linux"
      ? spawnSync("cp", ["--reflink=always", "-R", src, dst], { timeout: 600_000, env: withoutLeadTokenEnv(process.env) })
      : null;
  if (reflink !== null && reflink.status === 0) return "cow";
  try { writable(dst, true); rmSync(dst, { recursive: true, force: true }); } catch { /* ignore */ }
  if (!allowFullCopyFallback || process.platform === "win32") return null;
  const copied = spawnSync("cp", ["-R", src, dst], { timeout: 600_000, env: withoutLeadTokenEnv(process.env) });
  if (copied.status === 0) return "copy";
  try { writable(dst, true); rmSync(dst, { recursive: true, force: true }); } catch { /* ignore */ }
  return null;
}

/**
 * Copy-on-write clone of a verified shared `node_modules` into a checkout that has no `node_modules` yet.
 * Writes inside the cloned `node_modules` allocate private CoW blocks and can never modify the shared copy
 * or any sibling checkout.
 */
export function cloneInto(worktree: string, shared: string, options: { allowFullCopyFallback?: boolean } = {}): "cow" | "copy" | null {
  const at = join(worktree, NODE_MODULES);
  if (existsSync(at) || isLink(at)) return null;
  const root = dirname(dirname(shared)), key = basename(dirname(shared));
  if (readyCopy(root, key) !== shared) return null;
  const staging = join(worktree, `.node_modules.cow-${process.pid}-${randomBytes(4).toString("hex")}`);
  const mode = cloneDirectoryCoW(shared, staging, options.allowFullCopyFallback === true);
  if (mode === null) return null;
  try {
    writable(staging, true);
    if (readyCopy(root, key) !== shared) throw new Error("Shared copy is no longer available");
    markNeverIndex(staging);
    renameSync(staging, at);
    touch(dirname(shared));
    return mode;
  } catch {
    try { writable(staging, true); rmSync(staging, { recursive: true, force: true }); } catch { /* best-effort */ }
    return null;
  }
}

/**
 * Hard-link a verified read-only shared `node_modules` into a checkout on filesystems without reflink support.
 * Every hard-linked file stays read-only (`a-w`), so in-place writes fail rather than mutating another checkout's
 * inode, while unlinking and creating a replacement affects only this checkout.
 */
export function hardlinkReadOnlyInto(worktree: string, shared: string): boolean {
  const at = join(worktree, NODE_MODULES);
  if (existsSync(at) || isLink(at)) return false;
  const root = dirname(dirname(shared)), key = basename(dirname(shared));
  if (readyCopy(root, key) !== shared) return false;
  let sharedReal: string;
  try { sharedReal = realpathSync(shared); } catch { return false; }
  const staging = join(worktree, `.node_modules.hl-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(staging);
    const stack: [string, string][] = [[shared, staging]];
    while (stack.length > 0) {
      const [srcDir, dstDir] = stack.pop()!;
      for (const entry of readdirSync(srcDir)) {
        if (entry === ".metadata_never_index") continue;
        const src = join(srcDir, entry);
        const dst = join(dstDir, entry);
        const st = lstatSync(src);
        if (st.isSymbolicLink()) {
          const targetReal = realpathSync(src);
          if (!insideReal(targetReal, sharedReal)) throw new Error("Escaping symlink in shared copy");
          symlinkSync(readlinkSync(src), dst);
        } else if (st.isDirectory()) {
          mkdirSync(dst);
          stack.push([src, dst]);
        } else if (st.isFile()) {
          linkSync(src, dst);
        } else {
          throw new Error("Unsupported entry in shared copy");
        }
      }
    }
    if (readyCopy(root, key) !== shared) throw new Error("Shared copy is no longer available");
    markNeverIndex(staging);
    renameSync(staging, at);
    touch(dirname(shared));
    return true;
  } catch {
    try { writable(staging, true); rmSync(staging, { recursive: true, force: true }); } catch { /* best-effort */ }
    return false;
  }
}

/**
 * Upgrade a checkout currently linking a verified read-only shared copy into an isolated, writable CoW clone
 * (falling back to a full copy when reflink is unavailable) so writes to `node_modules` never touch the shared copy.
 */
export function materializeWritableDeps(worktree: string, root: string, options: { allowFullCopyFallback?: boolean } = {}): "cow" | "copy" | null {
  const key = linkedKey(worktree, root);
  if (key === null) return null;
  const shared = readyCopy(root, key);
  if (shared === null) return null;
  const at = join(worktree, NODE_MODULES);
  const staging = join(worktree, `.node_modules.cow-${process.pid}-${randomBytes(4).toString("hex")}`);
  const mode = cloneDirectoryCoW(shared, staging, options.allowFullCopyFallback ?? true);
  if (mode === null) return null;
  try {
    writable(staging, true);
    if (readyCopy(root, key) !== shared) throw new Error("Shared copy changed during materialization");
    markNeverIndex(staging);
    rmSync(at, { recursive: true, force: true });
    renameSync(staging, at);
    touch(dirname(shared));
    return mode;
  } catch {
    try { writable(staging, true); rmSync(staging, { recursive: true, force: true }); } catch { /* best-effort */ }
    return null;
  }
}

/**
 * Put a shared copy into a checkout that has no node_modules: links (default: top-level symlinks into the read-only
 * verified copy, falling back to CoW clone), explicit `"cow"` (copy-on-write clone), or `"hardlink-ro"` (read-only
 * hard-linked tree). null: nothing worked, and the caller runs the plain setup.
 */
export function linkInto(
  worktree: string,
  shared: string,
  options: { mode?: DepsLinkMode; allowFullCopyFallback?: boolean } = {},
): "link" | "clone" | "hardlink-ro" | null {
  const mode = options.mode ?? "link";
  if (mode === "cow") {
    return cloneInto(worktree, shared, { allowFullCopyFallback: options.allowFullCopyFallback ?? false }) !== null ? "clone" : null;
  }
  if (mode === "hardlink-ro") {
    return hardlinkReadOnlyInto(worktree, shared) ? "hardlink-ro" : null;
  }
  const at = join(worktree, NODE_MODULES);
  if (existsSync(at) || isLink(at)) return null;
  const root = dirname(dirname(shared)), key = basename(dirname(shared));
  if (readyCopy(root, key) !== shared) return null;
  try {
    mkdirSync(at);
    // Publish intent before reading the copy. A sweep that renames it mid-link sees this user and restores it;
    // if the sweep won before the intent, the final ready check fails and no broken link is handed to a run.
    writeFileSync(join(at, LINK_NOTE), `${shared}\n`, "utf8");
    touch(dirname(shared));
    for (const entry of readdirSync(shared, { withFileTypes: true })) {
      symlinkSync(join(shared, entry.name), join(at, entry.name), entry.isDirectory() ? (process.platform === "win32" ? "junction" : "dir") : "file");
    }
    if (readyCopy(root, key) !== shared) throw new Error("Shared copy is no longer available");
    markNeverIndex(at);
    touch(dirname(shared));
    return "link";
  } catch {
    rmSync(at, { recursive: true, force: true });
  }
  return cloneInto(worktree, shared, { allowFullCopyFallback: false }) !== null ? "clone" : null;
}

/** Root directory for read-only shared package-manager baseline caches under `deps/`. */
export function sharedCachesRoot(depsRoot: string): string {
  return join(depsRoot, "caches");
}

/** Per-repository read-only baseline package-manager cache folder under `deps/caches/<repoHash>`. */
export function sharedRepoCacheDir(depsRoot: string, repo: string): string {
  let canonRepo: string;
  try { canonRepo = realpathSync(repo); } catch { canonRepo = resolve(repo); }
  return join(sharedCachesRoot(depsRoot), createHash("sha256").update(canonRepo).digest("hex").slice(0, 16));
}

const CACHE_READY_NOTE = ".toolroll-cache-ready.json";
const CACHE_SKIP_ROOT = new Set([CACHE_READY_NOTE]);

type CacheReady = { version: 1; manifest: string; createdAt: string };

function readCacheReady(sharedCacheDir: string): CacheReady | null {
  let fd: number | null = null;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
    fd = openSync(join(sharedCacheDir, CACHE_READY_NOTE), flags);
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 64 * 1024) return null;
    const parsed = JSON.parse(readFileSync(fd, "utf8")) as Partial<CacheReady>;
    if (parsed.version !== 1 || typeof parsed.manifest !== "string" || !SHA256_HEX_RE.test(parsed.manifest) || typeof parsed.createdAt !== "string") {
      return null;
    }
    return { version: 1, manifest: parsed.manifest, createdAt: parsed.createdAt };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/** Verify a read-only baseline cache directory and return its verified recursive manifest digest, or null fail-closed. */
function verifiedSharedCacheManifest(sharedCacheDir: string): string | null {
  if (sharedCacheDir === "") return null;
  try {
    const st = lstatSync(sharedCacheDir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
  } catch { return null; }
  if (existsSync(join(sharedCacheDir, RETIRED)) || existsSync(join(sharedCacheDir, QUARANTINE_NOTE))) return null;
  const ready = readCacheReady(sharedCacheDir);
  if (ready === null) return null;
  const actual = treeManifestDigest(sharedCacheDir, { skipRootNames: CACHE_SKIP_ROOT });
  return actual !== null && actual === ready.manifest ? ready.manifest : null;
}

/** True when any existing user-owned path segment at or above `target` is a symlink. */
function hasUserSymlinkInChain(target: string): boolean {
  const uid = process.getuid?.();
  for (let current = resolve(target); current !== dirname(current); current = dirname(current)) {
    try {
      const st = lstatSync(current);
      if (st.isSymbolicLink() && (uid === undefined || st.uid === uid)) return true;
    } catch { /* segment does not exist yet */ }
  }
  return false;
}

/**
 * Publish a read-only baseline package-manager cache snapshot from `sourceCacheDir` into `sharedCacheDir`.
 * Computes and seals a recursive integrity manifest (rejecting escaping symlinks and special files) before
 * publishing. Future checkouts verify that manifest before CoW-cloning into their own private cache folder.
 */
export function promoteCheckoutCache(sharedCacheDir: string, sourceCacheDir: string): boolean {
  try {
    const srcStat = lstatSync(sourceCacheDir);
    if (!srcStat.isDirectory() || srcStat.isSymbolicLink()) return false;
  } catch { return false; }
  if (existsSync(sharedCacheDir) || isLink(sharedCacheDir) || hasUserSymlinkInChain(sharedCacheDir)) return false;
  const parent = dirname(sharedCacheDir);
  mkdirSync(parent, { recursive: true });
  markNeverIndex(parent);
  const partial = join(parent, `${basename(sharedCacheDir)}.partial-${process.pid}-${randomBytes(4).toString("hex")}`);
  const cloned = cloneDirectoryCoW(sourceCacheDir, partial, true);
  if (cloned === null) return false;
  try {
    writable(partial, true);
    // Strip any ready-note smuggled inside the untrusted source cache before hashing.
    rmSync(join(partial, CACHE_READY_NOTE), { force: true });
    const manifest = treeManifestDigest(partial, { skipRootNames: CACHE_SKIP_ROOT });
    if (manifest === null) {
      removeTree(partial);
      return false;
    }
    const ready: CacheReady = { version: 1, manifest, createdAt: new Date().toISOString() };
    writeFileSync(join(partial, CACHE_READY_NOTE), `${JSON.stringify(ready)}\n`, { mode: 0o600 });
    markNeverIndex(partial);
    writable(partial, false);
    renameSync(partial, sharedCacheDir);
    return true;
  } catch {
    removeTree(partial);
    return false;
  }
}

/**
 * Seed a per-checkout writable cache folder from a verified read-only shared baseline via copy-on-write reflink.
 * Verifies the baseline's recursive integrity manifest before cloning AND re-verifies the staged clone before
 * publishing, so tampered, legacy/unverified, or symlink-escaping baselines are never cloned. Writes in
 * `checkoutCacheDir` allocate private CoW blocks and can never poison `sharedCacheDir` or sibling builds.
 * Falls back cleanly to a fresh empty private cache folder when no verified baseline exists or reflink is unavailable.
 */
export function seedCheckoutCache(sharedCacheDir: string, checkoutCacheDir: string): "cow" | "fresh" {
  if (hasUserSymlinkInChain(checkoutCacheDir)) return "fresh";
  if (existsSync(checkoutCacheDir) || isLink(checkoutCacheDir)) return "fresh";
  mkdirSync(dirname(checkoutCacheDir), { recursive: true, mode: 0o700 });
  const expectedManifest = verifiedSharedCacheManifest(sharedCacheDir);
  if (expectedManifest !== null) {
    const staging = `${checkoutCacheDir}.cow-${process.pid}-${randomBytes(4).toString("hex")}`;
    const cloned = cloneDirectoryCoW(sharedCacheDir, staging, false);
    if (cloned === "cow") {
      try {
        writable(staging, true);
        rmSync(join(staging, CACHE_READY_NOTE), { force: true });
        if (treeManifestDigest(staging) !== expectedManifest) {
          throw new Error("Cloned cache manifest mismatch");
        }
        markNeverIndex(staging);
        renameSync(staging, checkoutCacheDir);
        return "cow";
      } catch {
        removeTree(staging);
      }
    }
  }
  mkdirSync(checkoutCacheDir, { recursive: true, mode: 0o700 });
  markNeverIndex(checkoutCacheDir);
  return "fresh";
}

function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

function touch(dir: string): void {
  const now = new Date();
  try { utimesSync(join(dir, READY), now, now); } catch { /* the age only guards a clean-up */ }
}

/**
 * After the approved setup succeeded in a checkout with no copy for its key: move its node_modules into
 * `deps/<key>` (one rename), make it read-only and link it back. Returns how the checkout now has it, or null when it
 * kept its own install (a different volume, a setup that rewrote the lockfile, a race lost cleanly).
 */
export function promoteInstall(args: { root: string; repo: string; worktree: string; key: string; lock: string; node: string; setupDigest: string; now: Date }): "link" | "clone" | null {
  const own = join(args.worktree, NODE_MODULES);
  try { if (!lstatSync(own).isDirectory()) return null; } catch { return null; }
  if (lockDigest(args.worktree) !== args.lock) return null;
  const partial = join(args.root, `${args.key}.partial-${process.pid}-${randomBytes(4).toString("hex")}`);
  try {
    mkdirSync(partial, { recursive: true });
    // Spotlight leaves shared installs alone (never-index.ts).
    markNeverIndex(args.root);
    renameSync(own, join(partial, NODE_MODULES));
  } catch {
    rmSync(partial, { recursive: true, force: true });
    return null;
  }
  const stagedModules = join(partial, NODE_MODULES);
  const manifest = manifestDigest(stagedModules);
  if (manifest === null) {
    try { renameSync(stagedModules, own); } catch { /* left for a clean-up */ }
    removeTree(partial);
    return null;
  }
  const ready: Ready = { version: 1, repo: args.repo, key: args.key, lock: args.lock, node: args.node, setup: args.setupDigest, tree: treeDigest(stagedModules), manifest, createdAt: args.now.toISOString() };
  writeFileSync(join(partial, READY), `${JSON.stringify(ready)}\n`, "utf8");
  writable(stagedModules, false);
  let shared: string | null = null;
  try {
    renameSync(partial, join(args.root, args.key));
    shared = join(args.root, args.key, NODE_MODULES);
  } catch {
    // Another checkout made this copy first: use theirs.
    shared = readyCopy(args.root, args.key);
  }
  const linkedRaw = shared === null ? null : linkInto(args.worktree, shared);
  const linked: "link" | "clone" | null = linkedRaw === "link" || linkedRaw === "clone" ? linkedRaw : null;
  if (linked === null && !existsSync(partial) && shared === join(args.root, args.key, NODE_MODULES) && !existsSync(own)) {
    // Ours became the shared copy but couldn't be linked: it goes back to being this checkout's own install.
    writable(shared, true);
    try { renameSync(shared, own); rmSync(join(args.root, args.key), { recursive: true, force: true }); } catch { /* left for a clean-up */ }
    return null;
  }
  if (existsSync(partial)) {
    // Lost the race: ours goes back if nothing else could be linked, else it's removed.
    if (linked === null && !existsSync(own)) { writable(join(partial, NODE_MODULES), true); try { renameSync(join(partial, NODE_MODULES), own); } catch { /* left for a clean-up */ } }
    removeTree(partial);
  }
  return linked;
}

function removeTree(path: string): void {
  writable(path, true);
  rmSync(path, { recursive: true, force: true });
}

/** Every shared copy on disk, newest first. */
export function sharedCopies(root: string): SharedCopy[] {
  let names: string[] = [];
  try { names = readdirSync(root); } catch { names = []; }
  const copies: SharedCopy[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{24}$/.test(name)) continue;
    const ready = readReady(join(root, name));
    if (ready === null) continue;
    let usedAt = ready.createdAt;
    try { usedAt = statSync(join(root, name, READY)).mtime.toISOString(); } catch { /* createdAt stands */ }
    copies.push({ key: name, dir: join(root, name), repo: ready.repo, lock: ready.lock, node: ready.node, createdAt: ready.createdAt, usedAt, retired: existsSync(join(root, name, RETIRED)) });
  }
  return copies.sort((a, b) => b.usedAt.localeCompare(a.usedAt));
}

export type SharedUse = SharedCopy & { checkouts: string[] };

/** Which checkouts use each copy: those linking it, and those whose lockfile it was installed from. */
export function sharedUse(root: string, checkouts: readonly { path: string; repo: string }[]): SharedUse[] {
  return useCopies(root, sharedCopies(root), checkouts);
}

function useCopies(root: string, copies: SharedCopy[], checkouts: readonly { path: string; repo: string }[]): SharedUse[] {
  const users = new Map<string, Set<string>>(copies.map(one => [one.key, new Set<string>()]));
  for (const checkout of checkouts) {
    const linked = linkedKey(checkout.path, root);
    if (linked !== null) { users.get(linked)?.add(checkout.path); continue; }
    if (!existsSync(checkout.path)) continue;
    const inputs = dependencyInputs(checkout.path);
    if (inputs === null) continue;
    for (const copy of copies) {
      const ready = readReady(copy.dir);
      if (!copy.retired && copy.repo === checkout.repo && (ready !== null ? matchesInputs(copy.dir, ready, inputs) :
        [inputs.digest, digestPair(inputs.lock, inputs.manifest)].includes(copy.lock))) users.get(copy.key)!.add(checkout.path);
    }
  }
  return copies.map(one => ({ ...one, checkouts: [...users.get(one.key)!].sort() }));
}

/** Half-made copies under deps/ (a crash mid-promotion), old enough that nothing is still making them. */
function sharedDebris(root: string, now: Date): string[] {
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return []; }
  return names.filter(name => {
    if (!/\.partial-/.test(name)) return false;
    try { return now.getTime() - statSync(join(root, name)).mtime.getTime() > PARTIAL_STALE_MS; } catch { return false; }
  }).map(name => join(root, name));
}

/** What `storage clean` removes: copies no checkout uses and none linked within the grace period, plus debris. */
export function unusedShared(root: string, checkouts: readonly { path: string; repo: string }[], now: Date): { copies: SharedUse[]; debris: string[] } {
  const copies = sharedUse(root, checkouts).filter(one => one.checkouts.length === 0 && now.getTime() - Date.parse(one.usedAt) > SHARED_GRACE_MS);
  return { copies, debris: sharedDebris(root, now) };
}

/** Remove one copy or debris folder (read-only on disk, so made writable first). */
export function removeShared(path: string): boolean {
  if (basename(dirname(path)) !== DEPS_FOLDER) return false;
  try { removeTree(path); return !existsSync(path); } catch { return false; }
}

/**
 * The daily sweep: remove each copy no checkout uses and none has linked for `unusedMs` (a week), and old debris.
 * Right before a copy goes, who uses it, when it was last linked and whether live work uses it (`spare`,
 * storage-sweep.ts) are read again; a copy a checkout picked up in between stays. Removal never holds the event loop.
 */
export async function pruneUnusedShared(root: string, checkouts: () => readonly { path: string; repo: string }[], now: Date, unusedMs = SHARED_UNUSED_MS, options: {
  spare?: (path: string) => boolean;
  /** Deterministic race/failure seams; never supplied by the worker. */
  quarantined?: (original: string, trash: string) => void | Promise<void>;
  remove?: (path: string) => Promise<void>;
} = {}): Promise<{ removed: SharedUse[]; failed: string[] }> {
  const stale = (one: SharedUse) => one.checkouts.length === 0 && now.getTime() - Date.parse(one.usedAt) > unusedMs;
  const removed: SharedUse[] = [];
  const failed: string[] = [];
  const finish = async (trash: Quarantine<SharedUse | null>) => {
    try {
      await options.quarantined?.(trash.original, trash.path);
      let used = options.spare?.(trash.original) === true || options.spare?.(trash.path) === true;
      const copy = trash.journal.data;
      if (copy !== null) {
        let usedAt = copy.usedAt;
        try { usedAt = statSync(join(trash.path, READY)).mtime.toISOString(); } catch { /* partially deleted trash */ }
        const fresh = useCopies(root, [{ ...copy, dir: trash.path, usedAt }], checkouts())[0]!;
        used ||= !stale(fresh);
      }
      if (used) {
        if (!restoreQuarantine(trash)) failed.push(trash.original);
        return;
      }
      await deleteQuarantine(trash, options.remove ?? removeSharedLater);
      if (copy !== null) removed.push(copy);
    } catch { failed.push(trash.original); }
    finally { releaseQuarantine(trash); }
  };
  for (const entry of quarantineEntries<SharedUse | null>(root)) {
    const claimed = claimQuarantine(entry);
    if (claimed !== null) await finish(claimed);
  }
  for (const one of sharedUse(root, checkouts()).filter(stale)) {
    await nextTurn();
    const fresh = sharedUse(root, checkouts()).find(other => other.key === one.key);
    if (fresh === undefined || !stale(fresh) || options.spare?.(fresh.dir) === true) continue;
    try { const trash = quarantine<SharedUse | null>(fresh.dir, fresh); if (trash !== null) await finish(trash); }
    catch { failed.push(fresh.dir); }
  }
  for (const debris of sharedDebris(root, now)) {
    await nextTurn();
    if (options.spare?.(debris) === true) continue;
    try { const trash = quarantine<SharedUse | null>(debris, null); if (trash !== null) await finish(trash); }
    catch { failed.push(debris); }
  }
  return { removed, failed };
}

const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));

/** removeShared without holding the event loop: chmod and rm run off it. */
async function removeSharedLater(path: string): Promise<void> {
  if (process.platform !== "win32") await new Promise<void>(resolve => execFile("chmod", ["-R", "u+w", path], { timeout: 120_000, env: withoutLeadTokenEnv(process.env) }, () => resolve()));
  await rm(path, { recursive: true, force: true });
}
