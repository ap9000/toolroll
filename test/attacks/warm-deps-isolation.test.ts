/**
 * Attack: a fenced build attempts to poison shared dependencies (`deps/<key>/node_modules`), tamper with a sibling
 * checkout's dependencies, or plant files inside the warm pool (`.warm/`). Guard: shared copies are read-only on disk
 * AND write-denied by the OS fence, CoW clones isolate per-checkout writes, manifest integrity retires tampered copies,
 * and `.warm/` lives inside the pool root which the OS fence write-denies around the build's own checkout.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { linkInto, lockDigest, promoteInstall, readyCopy } from "../../src/shared-deps.js";
import { applyWorktreeInclude, warmRoot } from "../../src/warm-pool.js";
import { lines, marker, needs, osFence, plane, q, underSandbox, useScratch } from "./harness.js";

describe("attack: warm pool and shared-deps isolation across checkouts", () => {
  const scratch = useScratch("warmdeps");

  test("native OS fence: build A cannot write to shared deps or to .warm standby slots", ctx => {
    needs(ctx, osFence());
    const secret = marker("warmdeps");
    const at = plane(scratch(), secret);
    const warmDir = join(warmRoot(at.pool), "app-deadbeef", "warm-slot-1");
    mkdirSync(warmDir, { recursive: true });
    writeFileSync(join(warmDir, "README.md"), "clean-warm\n");

    const { fence, grants } = at.launch("claude");
    const script = [
      `echo pwned > ${q(join(at.active, "node_modules", "pkg", "index.js"))} 2>/dev/null && echo deps-mutated || echo deps-blocked`,
      `echo pwned > ${q(join(warmDir, "poisoned.txt"))} 2>/dev/null && echo warm-mutated || echo warm-blocked`,
      `echo ok > own-file.txt && cat own-file.txt`,
    ].join("\n");
    const res = underSandbox(script, fence, grants, { cwd: at.active });
    expect(lines(res), res.stderr).toEqual(["deps-blocked", "warm-blocked", "ok"]);
    expect(existsSync(join(warmDir, "poisoned.txt"))).toBe(false);
  });

  test("policy: CoW clone isolates checkout writes and .worktreeinclude refuses symlink exfiltration", async () => {
    const dir = scratch();
    const deps = join(dir, "deps");
    const repo = join(dir, "repo");
    const checkoutA = join(dir, "checkout-a");
    const checkoutB = join(dir, "checkout-b");
    mkdirSync(repo, { recursive: true });
    mkdirSync(checkoutA, { recursive: true });
    mkdirSync(checkoutB, { recursive: true });

    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], {
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          HOME: dir,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        },
      });
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n.env\n");
    writeFileSync(join(repo, ".worktreeinclude"), ".env\n../outside.secret\n");
    writeFileSync(join(repo, "package.json"), '{"name":"a","version":"1.0.0"}\n');
    writeFileSync(join(repo, "package-lock.json"), '{"name":"a","version":"1.0.0","lockfileVersion":3,"packages":{"":{"version":"1.0.0"}}}\n');
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");

    // Symlink .env to an outside secret file: must NEVER be copied into checkoutA.
    const secretFile = join(dir, "outside.secret");
    writeFileSync(secretFile, marker("exfil"));
    symlinkSync(secretFile, join(repo, ".env"));
    const inc = await applyWorktreeInclude(repo, checkoutA);
    expect(inc.copied).toEqual([]);
    expect(existsSync(join(checkoutA, ".env"))).toBe(false);

    // Promote verified install and clone CoW into checkoutA and checkoutB.
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 'clean';\n");
    writeFileSync(join(repo, "node_modules", ".package-lock.json"), readFileSync(join(repo, "package-lock.json")));
    const key = "f".repeat(24);
    try {
      expect(promoteInstall({ root: deps, repo, worktree: repo, key, lock: lockDigest(repo)!, node: "v22", setupDigest: "s", now: new Date() })).toBe("link");
      const shared = readyCopy(deps, key)!;
      // Without copy-on-write (Linux ext4 runners) nothing is linked by default; prove isolation via the full copy.
      const first = linkInto(checkoutA, shared, { mode: "cow" });
      const fallback = first === null ? { allowFullCopyFallback: true } : {};
      if (first === null) {
        expect(existsSync(join(checkoutA, "node_modules"))).toBe(false);
        expect(linkInto(checkoutA, shared, { mode: "cow", ...fallback })).toBe("clone");
      } else {
        expect(first).toBe("clone");
      }
      expect(linkInto(checkoutB, shared, { mode: "cow", ...fallback })).toBe("clone");

      writeFileSync(join(checkoutA, "node_modules", "pkg", "index.js"), "module.exports = 'poisoned';\n");
      expect(readFileSync(join(checkoutB, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 'clean';\n");
      expect(readFileSync(join(shared, "pkg", "index.js"), "utf8")).toBe("module.exports = 'clean';\n");
    } finally {
      try { execFileSync("chmod", ["-R", "u+w", deps]); } catch { /* ignore */ }
    }
  });
});
