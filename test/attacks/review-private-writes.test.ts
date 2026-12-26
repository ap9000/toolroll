/**
 * Attack: a reviewer's approved check leaving files for the person's own tools. Candidate test code, run by the real
 * fencedReviewCheckRunner under the OS guard, tries the home folder, npm's and Claude's folders there and the shared
 * temporary folder. Each is refused, and its own private temporary folder works.
 */
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { linuxFenceAvailable, macosFenceAvailable } from "../../src/agent-fence.js";
import { fencedReviewCheckRunner } from "../../src/invoke.js";
import { openStore } from "../../src/store.js";
import { git, repository, useScratch } from "./harness.js";

const scratch = useScratch("review-private-writes");
const OS_FENCE = macosFenceAvailable() || linuxFenceAvailable();

describe("attack: private-only writes for review checks", () => {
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
          "const spec = JSON.parse(process.argv[2]);",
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
        const spec = JSON.stringify({ npmTarget, claudeDebugTarget, sharedTmpTarget, privateTmpTarget, homeRootTarget });
        const ran = await runner(process.execPath, ["probe-home-writes.mjs", spec], { cwd: checkout, timeoutMs: 30_000 });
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
