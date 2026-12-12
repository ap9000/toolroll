import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { fenceGrants, srtTermsOf } from "./agent-fence.js";
import {
  cloneInto,
  linkInto,
  linkedKey,
  lockDigest,
  manifestDigest,
  materializeWritableDeps,
  promoteCheckoutCache,
  promoteInstall,
  readyCopy,
  seedCheckoutCache,
  sharedCachesRoot,
} from "./shared-deps.js";

const T0 = new Date("2026-12-10T11:00:00.000Z");
const REPO = "/code/example";

function makeCheckout(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{"name":"example","version":"1.0.0","dependencies":{"left-pad":"1.3.0"}}\n');
  writeFileSync(
    join(dir, "package-lock.json"),
    '{"name":"example","version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"},"node_modules/left-pad":{"version":"1.3.0"}}}\n',
  );
  return dir;
}

function fakeInstall(dir: string): void {
  mkdirSync(join(dir, "node_modules", "left-pad"), { recursive: true });
  mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "left-pad", "index.js"), "module.exports = 'verified';\n");
  writeFileSync(join(dir, "node_modules", "left-pad", "cli.js"), "#!/usr/bin/env node\nconsole.log('ok');\n", { mode: 0o755 });
  symlinkSync("../left-pad/cli.js", join(dir, "node_modules", ".bin", "left-pad"));
  writeFileSync(join(dir, "node_modules", ".package-lock.json"), readFileSync(join(dir, "package-lock.json")));
}

describe("shared-deps copy-on-write, integrity manifest and CoW caches", () => {
  let root: string;
  let deps: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "shared-deps-cow-")));
    deps = join(root, "deps");
  });

  afterEach(() => {
    try { execFileSync("chmod", ["-R", "u+w", root]); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  });

  test("the fence grants a promoted install without npm's hidden lock only while its manifest verifies", () => {
    const worktree = makeCheckout(root, "linked");
    fakeInstall(worktree);
    rmSync(join(worktree, "node_modules", ".package-lock.json"));
    const key = "a".repeat(24);
    const linked = { repo: REPO, setupDigest: "s1" };
    expect(promoteInstall({ root: deps, worktree, key, lock: lockDigest(worktree)!, node: "v22", now: T0, ...linked })).toBe("link");

    const dir = join(deps, key);
    const modules = join(dir, "node_modules");
    const grants = () => fenceGrants({ databaseFile: join(root, "orders.db"), worktree, linked });
    const granted = grants();
    expect(granted.readable).toEqual([modules]);
    const terms = srtTermsOf([deps], granted);
    expect(terms.readConfig.allowWithinDeny).toEqual([dir, modules]);
    expect(terms.writeConfig.denyWithinAllow).toContain(deps);

    // The same link and setup stamp cannot authorize a pre-manifest copy, even with tree: null.
    const note = join(dir, "ready.json");
    const ready = JSON.parse(readFileSync(note, "utf8"));
    delete ready.manifest;
    writeFileSync(note, JSON.stringify(ready));
    expect(grants().readable).toEqual([]);
    expect(existsSync(join(dir, "retired"))).toBe(true);
  });

  test("manifestDigest detects tampering in .bin or top-level entries even when .package-lock.json is unchanged", () => {
    const first = makeCheckout(root, "first");
    fakeInstall(first);
    const key = "1".repeat(24);
    expect(promoteInstall({ root: deps, repo: REPO, worktree: first, key, lock: lockDigest(first)!, node: "v22 darwin arm64", setupDigest: "s1", now: T0 })).toBe("link");

    const shared = join(deps, key, "node_modules");
    expect(manifestDigest(shared)).toMatch(/^[0-9a-f]{64}$/);
    expect(readyCopy(deps, key)).toBe(shared);

    // Tamper with a .bin symlink target WITHOUT touching .package-lock.json.
    execFileSync("chmod", ["-R", "u+w", shared]);
    rmSync(join(shared, ".bin", "left-pad"));
    writeFileSync(join(shared, ".bin", "left-pad"), "#!/bin/sh\necho pwned\n");

    expect(readyCopy(deps, key)).toBeNull();
    expect(existsSync(join(deps, key, "retired"))).toBe(true);
  });

  test("manifestDigest refuses a node_modules containing a symlink that escapes node_modules", () => {
    const outside = join(root, "outside.js");
    writeFileSync(outside, "secret");
    const bad = makeCheckout(root, "bad");
    fakeInstall(bad);
    symlinkSync(outside, join(bad, "node_modules", "escape"));
    expect(manifestDigest(join(bad, "node_modules"))).toBeNull();
  });

  test("manifestDigest hashes nested package contents and symlink targets recursively, rejects nested escaping symlinks, and readyCopy retires legacy copies without a manifest", () => {
    const first = makeCheckout(root, "first");
    fakeInstall(first);
    // Add a nested subdirectory file and an internal symlink inside a package.
    mkdirSync(join(first, "node_modules", "left-pad", "lib"), { recursive: true });
    writeFileSync(join(first, "node_modules", "left-pad", "lib", "helper.js"), "module.exports = 'clean';\n");
    symlinkSync("../index.js", join(first, "node_modules", "left-pad", "lib", "alias.js"));

    const key = "9".repeat(24);
    expect(promoteInstall({ root: deps, repo: REPO, worktree: first, key, lock: lockDigest(first)!, node: "v22 darwin arm64", setupDigest: "s1", now: T0 })).toBe("link");
    const shared = join(deps, key, "node_modules");
    const initialDigest = manifestDigest(shared);
    expect(initialDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(readyCopy(deps, key)).toBe(shared);

    // Probe 1: same-size modification of nested package code WITHOUT changing .package-lock.json or top-level names.
    execFileSync("chmod", ["-R", "u+w", shared]);
    writeFileSync(join(shared, "left-pad", "lib", "helper.js"), "module.exports = 'pwned';\n");
    const tamperedDigest = manifestDigest(shared);
    expect(tamperedDigest).not.toBeNull();
    expect(tamperedDigest).not.toBe(initialDigest);
    expect(readyCopy(deps, key)).toBeNull();
    expect(existsSync(join(deps, key, "retired"))).toBe(true);

    // Probe 2: nested symlink escaping node_modules anywhere inside a package is rejected fail-closed.
    const outside = join(root, "secret.txt");
    writeFileSync(outside, "top-secret");
    const escaped = makeCheckout(root, "escaped");
    fakeInstall(escaped);
    mkdirSync(join(escaped, "node_modules", "left-pad", "nested"), { recursive: true });
    symlinkSync(outside, join(escaped, "node_modules", "left-pad", "nested", "escape"));
    expect(manifestDigest(join(escaped, "node_modules"))).toBeNull();
    expect(promoteInstall({ root: deps, repo: REPO, worktree: escaped, key: "8".repeat(24), lock: lockDigest(escaped)!, node: "v22 darwin arm64", setupDigest: "s1", now: T0 })).toBeNull();

    // Probe 3: nested symlink whose target changes (even to another internal file) changes the manifest digest.
    const internal = makeCheckout(root, "internal");
    fakeInstall(internal);
    writeFileSync(join(internal, "node_modules", "left-pad", "alt.js"), "module.exports = 'alt';\n");
    symlinkSync("./index.js", join(internal, "node_modules", "left-pad", "entry.js"));
    const linkDigestBefore = manifestDigest(join(internal, "node_modules"));
    expect(linkDigestBefore).toMatch(/^[0-9a-f]{64}$/);
    rmSync(join(internal, "node_modules", "left-pad", "entry.js"));
    symlinkSync("./alt.js", join(internal, "node_modules", "left-pad", "entry.js"));
    const linkDigestAfter = manifestDigest(join(internal, "node_modules"));
    expect(linkDigestAfter).not.toBe(linkDigestBefore);

    // Probe 4: legacy shared copy lacking a verified manifest is refused and retired by readyCopy.
    const legacyKey = "7".repeat(24);
    const legacySrc = makeCheckout(root, "legacy");
    fakeInstall(legacySrc);
    const legacyDir = join(deps, legacyKey);
    const legacyModules = join(legacyDir, "node_modules");
    mkdirSync(legacyDir, { recursive: true });
    execFileSync("cp", ["-R", join(legacySrc, "node_modules"), legacyModules]);
    const treeHash = execFileSync(process.execPath, [
      "-e",
      `const c=require("node:crypto"),f=require("node:fs");process.stdout.write(c.createHash("sha256").update(f.readFileSync(process.argv[1])).digest("hex"))`,
      join(legacyModules, ".package-lock.json"),
    ], { encoding: "utf8" });
    writeFileSync(
      join(legacyDir, "ready.json"),
      JSON.stringify({ version: 1, repo: REPO, key: legacyKey, lock: lockDigest(legacySrc)!, node: "v22 darwin arm64", setup: "s1", tree: treeHash, createdAt: T0.toISOString() }),
    );
    expect(readyCopy(deps, legacyKey)).toBeNull();
    expect(existsSync(join(legacyDir, "retired"))).toBe(true);
  });

  test("CoW clone mode isolates writes: mutating checkout A's node_modules never alters shared copy or checkout B", () => {
    const first = makeCheckout(root, "first");
    const checkoutA = makeCheckout(root, "checkout-a");
    const checkoutB = makeCheckout(root, "checkout-b");
    fakeInstall(first);
    const key = "2".repeat(24);
    expect(promoteInstall({ root: deps, repo: REPO, worktree: first, key, lock: lockDigest(first)!, node: "v22 darwin arm64", setupDigest: "s1", now: T0 })).toBe("link");
    const shared = readyCopy(deps, key)!;

    // Where the filesystem can't reflink (Linux ext4 runners) nothing is linked by default; prove isolation via the full copy.
    const first0 = linkInto(checkoutA, shared, { mode: "cow" });
    const fallback = first0 === null ? { allowFullCopyFallback: true } : {};
    const modeA = first0 ?? linkInto(checkoutA, shared, { mode: "cow", ...fallback });
    const modeB = linkInto(checkoutB, shared, { mode: "cow", ...fallback });
    expect(modeA).toBe("clone");
    expect(modeB).toBe("clone");

    // Checkout A modifies left-pad in place (CoW copy allocates private blocks).
    writeFileSync(join(checkoutA, "node_modules", "left-pad", "index.js"), "module.exports = 'mutated-by-a';\n");

    // Shared copy and checkout B remain strictly untouched!
    expect(readFileSync(join(shared, "left-pad", "index.js"), "utf8")).toBe("module.exports = 'verified';\n");
    expect(readFileSync(join(checkoutB, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 'verified';\n");
    expect(readyCopy(deps, key)).toBe(shared);
  });

  test("materializeWritableDeps upgrades a read-only linked checkout to an isolated writable CoW copy", () => {
    const first = makeCheckout(root, "first");
    const worker = makeCheckout(root, "worker");
    fakeInstall(first);
    const key = "4".repeat(24);
    promoteInstall({ root: deps, repo: REPO, worktree: first, key, lock: lockDigest(first)!, node: "v22 darwin arm64", setupDigest: "s1", now: T0 });
    const shared = readyCopy(deps, key)!;

    expect(linkInto(worker, shared)).toBe("link");
    expect(linkedKey(worker, deps)).toBe(key);

    // Upgrade to writable CoW copy when a task needs to mutate node_modules.
    const materialized = materializeWritableDeps(worker, deps);
    expect(materialized === "cow" || materialized === "copy").toBe(true);
    expect(linkedKey(worker, deps)).toBeNull();
    expect(lstatSync(join(worker, "node_modules", "left-pad")).isSymbolicLink()).toBe(false);

    writeFileSync(join(worker, "node_modules", "left-pad", "index.js"), "module.exports = 'worker-own';\n");
    expect(readFileSync(join(shared, "left-pad", "index.js"), "utf8")).toBe("module.exports = 'verified';\n");
    expect(readyCopy(deps, key)).toBe(shared);

    // Direct cloneInto also refuses to overwrite an existing node_modules.
    expect(cloneInto(worker, shared)).toBeNull();
  });

  test("shared read-only project caches seed per-checkout writable CoW caches without cross-build contamination", () => {
    const cachesRoot = sharedCachesRoot(deps);
    const sharedNpm = join(cachesRoot, "repo-abc", "npm");
    const seedSrc = join(root, "seed-cache");
    mkdirSync(join(seedSrc, "_cacache"), { recursive: true });
    writeFileSync(join(seedSrc, "_cacache", "entry.json"), '{"pkg":"left-pad"}\n');

    expect(promoteCheckoutCache(sharedNpm, seedSrc)).toBe(true);
    // Shared baseline cache is read-only.
    expect(() => writeFileSync(join(sharedNpm, "_cacache", "entry.json"), "poisoned")).toThrow();

    const cacheA = join(root, "checkout-a-cache");
    const cacheB = join(root, "checkout-b-cache");
    const kindA = seedCheckoutCache(sharedNpm, cacheA);
    const kindB = seedCheckoutCache(sharedNpm, cacheB);
    expect(kindA === "cow" || kindA === "empty").toBe(true);
    expect(kindB === "cow" || kindB === "empty").toBe(true);

    if (kindA === "cow") {
      expect(readFileSync(join(cacheA, "_cacache", "entry.json"), "utf8")).toBe('{"pkg":"left-pad"}\n');
      writeFileSync(join(cacheA, "_cacache", "entry.json"), '{"pkg":"poisoned-by-a"}\n');
      writeFileSync(join(cacheA, "_cacache", "extra.json"), "only-a\n");
      // Shared baseline and checkout B's cache are completely untouched!
      expect(readFileSync(join(sharedNpm, "_cacache", "entry.json"), "utf8")).toBe('{"pkg":"left-pad"}\n');
      expect(readFileSync(join(cacheB, "_cacache", "entry.json"), "utf8")).toBe('{"pkg":"left-pad"}\n');
      expect(existsSync(join(cacheB, "_cacache", "extra.json"))).toBe(false);
    }
  });

  test("seedCheckoutCache verifies baseline manifest before cloning and rejects unverified, tampered, or escaping baselines", () => {
    const cachesRoot = sharedCachesRoot(deps);

    // 1. Legacy/unverified baseline containing only a bare ready-note without a manifest is refused (fresh empty cache).
    const legacyBaseline = join(cachesRoot, "legacy-repo");
    mkdirSync(join(legacyBaseline, "npm"), { recursive: true });
    writeFileSync(join(legacyBaseline, "npm", "poisoned.js"), "evil()\n");
    writeFileSync(join(legacyBaseline, ".toolroll-cache-ready.json"), JSON.stringify({ version: 1, createdAt: T0.toISOString() }));
    const legacyTarget = join(root, "legacy-checkout-cache");
    expect(seedCheckoutCache(legacyBaseline, legacyTarget)).toBe("empty");
    expect(existsSync(join(legacyTarget, "npm", "poisoned.js"))).toBe(false);

    // 2. Promoted baseline tampered with after promotion is refused (fresh empty cache, poisoned file never cloned).
    const seedSrc = join(root, "verified-seed");
    mkdirSync(join(seedSrc, "corepack"), { recursive: true });
    writeFileSync(join(seedSrc, "corepack", "shim.js"), "console.log('clean');\n");
    const verifiedBaseline = join(cachesRoot, "verified-repo");
    expect(promoteCheckoutCache(verifiedBaseline, seedSrc)).toBe(true);
    execFileSync("chmod", ["-R", "u+w", verifiedBaseline]);
    writeFileSync(join(verifiedBaseline, "corepack", "shim.js"), "console.log('pwned');\n");
    const tamperedTarget = join(root, "tampered-checkout-cache");
    expect(seedCheckoutCache(verifiedBaseline, tamperedTarget)).toBe("empty");
    expect(existsSync(join(tamperedTarget, "corepack", "shim.js"))).toBe(false);

    // 3. Source cache with an escaping symlink cannot be promoted.
    const outside = join(root, "cache-secret.txt");
    writeFileSync(outside, "SECRET");
    const escapingSrc = join(root, "escaping-seed");
    mkdirSync(join(escapingSrc, "cargo"), { recursive: true });
    symlinkSync(outside, join(escapingSrc, "cargo", "escape"));
    expect(promoteCheckoutCache(join(cachesRoot, "escaping-repo"), escapingSrc)).toBe(false);
  });
});
