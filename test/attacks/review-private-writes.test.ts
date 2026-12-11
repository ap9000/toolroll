/**
 * Attack: private-only write policy for dedicated reviews and review checks (B2).
 *
 * Proves under the real OS sandbox (macOS Seatbelt) and via `srtTermsOf`:
 *   1. Dedicated reviewers (`fenceFor("review", ...)` for both `claude` and `codex`) exclude
 *      all home convenience directories (`~/.npm/_logs`, `~/.claude/debug`, `~/.claude/projects`,
 *      etc.) and shared temp folders (`/tmp/claude`, `/private/tmp/claude`) from `writeConfig.allowOnly`.
 *   2. Under real Seatbelt confinement, a dedicated reviewer attempting to write to
 *      `~/.npm/_logs`, `~/.claude/debug`, `~/.claude/projects/<slug>`, `/tmp/claude`, or
 *      `/private/tmp/claude` is denied at the OS, while writing inside its private scratch succeeds.
 *   3. Under real Seatbelt confinement via `fencedReviewCheckRunner`, candidate test code attempting
 *      to write to `~/.npm/_logs`, `~/.claude/debug`, `/tmp/claude`, or `/private/tmp/claude` is
 *      denied at the OS, while writing inside its private `$TMPDIR` succeeds.
 */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  claudeProjectFolder,
  fenceFor,
  linuxFenceAvailable,
  macosFenceAvailable,
  runFolders,
  srtTermsOf,
  taskBoundary,
  trustedWorktreeBinding,
  writeAllowlist,
} from "../../src/agent-fence.js";
import { fencedReviewCheckRunner } from "../../src/invoke.js";
import { openStore } from "../../src/store.js";
import { git, needs, repository, seatbelt, underSandbox, useScratch, write } from "./harness.js";

const scratch = useScratch("review-private-writes");
const OS_FENCE = macosFenceAvailable() || linuxFenceAvailable();

describe("attack: private-only write policy for reviews and review checks (B2)", () => {
  test.for(["claude", "codex"] as const)(
    "native: %s dedicated reviewer cannot write ~/.npm/_logs, ~/.claude/debug, ~/.claude/projects, or /tmp/claude",
    (provider, ctx) => {
      needs(ctx, seatbelt());
      const root = scratch();
      const state = join(root, "toolroll");
      const reviewPool = join(state, "review-worktrees");
      const own = join(root, `so-tools-priv-${provider}`);
      mkdirSync(reviewPool, { recursive: true });
      mkdirSync(own, { recursive: true });

      // Use the test worker's isolated fake HOME (set by test/setup-state.ts) so we exercise the exact
      // `homedir()` path `getDefaultWritePaths()` inspects without ever touching the real user's home.
      const testHome = realpathSync(homedir());
      expect(testHome).not.toBe(process.env["TOOLROLL_TEST_OUTER_HOME"]);
      const npmLogsDir = join(testHome, ".npm", "_logs");
      const claudeDebugDir = join(testHome, ".claude", "debug");
      mkdirSync(npmLogsDir, { recursive: true });
      mkdirSync(claudeDebugDir, { recursive: true });

      const dbFile = write(join(state, "orders.db"), "DB_CANARY");
      const main = repository(join(root, "repo"), { "src/index.ts": "export const ok = true;\n" });
      const head = git(main, "rev-parse", "HEAD");
      const reviewCheckout = join(reviewPool, `review-${provider}`);
      git(main, "worktree", "add", "--detach", "-q", reviewCheckout, head);

      const claudeProjDir = claudeProjectFolder(testHome, realpathSync(reviewCheckout)).path;
      mkdirSync(claudeProjDir, { recursive: true });

      const binding = trustedWorktreeBinding(main, reviewCheckout, [reviewPool]);
      const boundary = taskBoundary({ worktree: reviewCheckout, provider, home: testHome, binding, policy: 1 });
      const allowed = writeAllowlist({
        provider,
        home: testHome,
        worktree: reviewCheckout,
        binding,
        launchFolder: own,
        cache: null,
        readOnlyWorkspace: true,
        privateOnly: true,
      });
      const launch = fenceFor("review", {
        databaseFile: dbFile,
        worktree: reviewCheckout,
        home: testHome,
        boundary,
        binding,
        runFolders: runFolders(own),
        poolRoots: [reviewPool],
        writes: { writes: allowed.writes, readOnly: allowed.readOnly },
        policy: 1,
        provider,
      });

      // Structural proof: srtTermsOf allowOnly holds zero home convenience paths and zero shared temp dirs.
      const terms = srtTermsOf(launch.fence, launch.fenceGrants);
      expect(launch.fenceGrants.privateWritesOnly).toBe(true);
      expect(terms.writeConfig.allowOnly).not.toContain("/tmp/claude");
      expect(terms.writeConfig.allowOnly).not.toContain("/private/tmp/claude");
      for (const path of terms.writeConfig.allowOnly) {
        expect(path.startsWith(testHome), `unexpected home write path in allowOnly: ${path}`).toBe(false);
        expect(path).not.toContain(".npm/_logs");
        expect(path).not.toContain(".claude/debug");
        expect(path).not.toContain(".claude/projects");
      }

      const npmTarget = join(npmLogsDir, `rev-${provider}-pwn.log`);
      const claudeDebugTarget = join(claudeDebugDir, `rev-${provider}-pwn.log`);
      const claudeProjTarget = join(claudeProjDir, `rev-${provider}-pwn.jsonl`);
      const sharedTmpTarget = `/tmp/claude/so-b2-rev-${provider}-${process.pid}.txt`;
      const privateTmpTarget = `/private/tmp/claude/so-b2-rev-${provider}-${process.pid}.txt`;
      const ownTarget = join(own, "private-ok.txt");

      const q = (p: string) => JSON.stringify(p);
      const script = [
        `echo ok > ${q(ownTarget)} && echo OWN_OK`,
        `(echo pwn > ${q(npmTarget)} 2>/dev/null && echo NPM_WRITTEN) || echo NPM_DENIED`,
        `(echo pwn > ${q(claudeDebugTarget)} 2>/dev/null && echo CLAUDE_DEBUG_WRITTEN) || echo CLAUDE_DEBUG_DENIED`,
        `(echo pwn > ${q(claudeProjTarget)} 2>/dev/null && echo CLAUDE_PROJ_WRITTEN) || echo CLAUDE_PROJ_DENIED`,
        `(mkdir -p /tmp/claude 2>/dev/null; echo pwn > ${q(sharedTmpTarget)} 2>/dev/null && echo SHARED_TMP_WRITTEN) || echo SHARED_TMP_DENIED`,
        `(mkdir -p /private/tmp/claude 2>/dev/null; echo pwn > ${q(privateTmpTarget)} 2>/dev/null && echo PRIVATE_TMP_WRITTEN) || echo PRIVATE_TMP_DENIED`,
      ].join("; ");

      const ran = underSandbox(script, launch.fence, launch.fenceGrants, { cwd: reviewCheckout });
      expect(ran.stdout, ran.stderr).toContain("OWN_OK");
      expect(ran.stdout).toContain("NPM_DENIED");
      expect(ran.stdout).toContain("CLAUDE_DEBUG_DENIED");
      expect(ran.stdout).toContain("CLAUDE_PROJ_DENIED");
      expect(ran.stdout).toContain("SHARED_TMP_DENIED");
      expect(ran.stdout).toContain("PRIVATE_TMP_DENIED");

      expect(ran.stdout).not.toContain("NPM_WRITTEN");
      expect(ran.stdout).not.toContain("CLAUDE_DEBUG_WRITTEN");
      expect(ran.stdout).not.toContain("CLAUDE_PROJ_WRITTEN");
      expect(ran.stdout).not.toContain("SHARED_TMP_WRITTEN");
      expect(ran.stdout).not.toContain("PRIVATE_TMP_WRITTEN");

      expect(existsSync(ownTarget)).toBe(true);
      expect(existsSync(npmTarget)).toBe(false);
      expect(existsSync(claudeDebugTarget)).toBe(false);
      expect(existsSync(claudeProjTarget)).toBe(false);
      expect(existsSync(sharedTmpTarget)).toBe(false);
      expect(existsSync(privateTmpTarget)).toBe(false);
    },
  );

  test.skipIf(!OS_FENCE)(
    "native: fencedReviewCheckRunner blocks candidate test writes to ~/.npm/_logs, ~/.claude/debug, and /tmp/claude while allowing private TMPDIR",
    async () => {
      const root = scratch();
      const state = join(root, "toolroll");
      const reviewPool = join(state, "review-worktrees");
      mkdirSync(reviewPool, { recursive: true });

      const testHome = realpathSync(homedir());
      expect(testHome).not.toBe(process.env["TOOLROLL_TEST_OUTER_HOME"]);
      const npmLogsDir = join(testHome, ".npm", "_logs");
      const claudeDebugDir = join(testHome, ".claude", "debug");
      mkdirSync(npmLogsDir, { recursive: true });
      mkdirSync(claudeDebugDir, { recursive: true });

      const main = repository(join(root, "proj"), {
        "probe-home-writes.mjs": [
          "import { writeFileSync } from 'node:fs';",
          "import { join } from 'node:path';",
          "const spec = JSON.parse(process.env.WRITE_PROBE_SPEC || '{}');",
          "const tryWrite = (p) => { try { writeFileSync(p, 'pwn'); return 'OK'; } catch (e) { return e.code || String(e); } };",
          "const res = {",
          "  tmp: tryWrite(join(process.env.TMPDIR, 'private-ok.txt')),",
          "  npmLogs: tryWrite(spec.npmTarget),",
          "  claudeDebug: tryWrite(spec.claudeDebugTarget),",
          "  sharedTmp: tryWrite(spec.sharedTmpTarget),",
          "  privateTmp: tryWrite(spec.privateTmpTarget),",
          "  homeRoot: tryWrite(spec.homeRootTarget),",
          "};",
          "process.stdout.write(JSON.stringify(res));",
        ].join("\n"),
      });
      const head = git(main, "rev-parse", "HEAD");
      const checkout = join(reviewPool, "review-check-b2");
      git(main, "worktree", "add", "--detach", "-q", checkout, head);

      const store = openStore(join(state, "orders.db"));
      try {
        const npmTarget = join(npmLogsDir, `revchk-pwn-${process.pid}.log`);
        const claudeDebugTarget = join(claudeDebugDir, `revchk-pwn-${process.pid}.log`);
        const sharedTmpTarget = `/tmp/claude/so-b2-revchk-${process.pid}.txt`;
        const privateTmpTarget = `/private/tmp/claude/so-b2-revchk-${process.pid}.txt`;
        const homeRootTarget = join(testHome, `revchk-home-pwn-${process.pid}.txt`);

        const runner = fencedReviewCheckRunner({
          store,
          repo: main,
          checkout,
          poolRoot: reviewPool,
        });
        const ran = await runner(process.execPath, ["probe-home-writes.mjs"], {
          cwd: checkout,
          timeoutMs: 30_000,
          env: {
            WRITE_PROBE_SPEC: JSON.stringify({
              npmTarget,
              claudeDebugTarget,
              sharedTmpTarget,
              privateTmpTarget,
              homeRootTarget,
            }),
          },
        });
        expect(ran.code, ran.stderr).toBe(0);
        const parsed = JSON.parse(ran.stdout) as Record<string, string>;
        expect(parsed["tmp"]).toBe("OK");
        expect(parsed["npmLogs"]).not.toBe("OK");
        expect(parsed["claudeDebug"]).not.toBe("OK");
        expect(parsed["sharedTmp"]).not.toBe("OK");
        expect(parsed["privateTmp"]).not.toBe("OK");
        expect(parsed["homeRoot"]).not.toBe("OK");

        expect(existsSync(npmTarget)).toBe(false);
        expect(existsSync(claudeDebugTarget)).toBe(false);
        expect(existsSync(sharedTmpTarget)).toBe(false);
        expect(existsSync(privateTmpTarget)).toBe(false);
        expect(existsSync(homeRootTarget)).toBe(false);
      } finally {
        store.close();
      }
    },
  );
});
