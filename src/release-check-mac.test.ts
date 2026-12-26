import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CI_PART_EVIDENCE } from "../scripts/release-check-ci.mjs";
import { gitIn, repoWith, script, LOCAL_TAGS } from "../test/release-check-fixture.js";

describe("node scripts/release-check.mjs", () => {
  test("exact CI reuse runs macOS files locally, while --full still invokes the entire unit suite", ({ onTestFinished }) => {
    const at = mkdtempSync(join(tmpdir(), "so-release-check-"));
    onTestFinished(() => rmSync(at, { recursive: true, force: true }));
    const manifest = JSON.stringify({ name: "fixture", scripts: { typecheck: "node -e 0", build: "node -e 0", "test:all": "node units.cjs" } });
    const linuxOnlyCiYml = [
      "jobs:",
      "  test-shard:",
      "    name: node 24 · shard ${{ matrix.shard }}/12",
      "    strategy:",
      "      matrix:",
      "        shard: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]",
      "  test:",
      "    name: node 24 · ubuntu-latest",
    ].join("\n") + "\n";
    const linuxJobsSpec = JSON.stringify(
      CI_PART_EVIDENCE.units.map(({ job, steps }) => ({
        name: job,
        steps: steps.map(req => ({ name: Array.isArray(req) ? req[0]! : req, status: "completed", conclusion: "success" })),
      })),
    );
    const gh = `#!/usr/bin/env node
const { execFileSync } = require('node:child_process');
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const common = { event: "push", head_sha: sha, status: 'completed', conclusion: 'success' };
const specs = ${linuxJobsSpec};
console.log(JSON.stringify(process.argv.at(-1).includes('/attempts/')
  ? [{ jobs: specs.map(spec => ({ ...common, run_id: 1, name: spec.name, steps: spec.steps })) }]
  : [{ workflow_runs: [{ ...common, id: 1, run_attempt: 1, path: '.github/workflows/ci.yml' }] }]));
`;
    const base = repoWith(at, { "package.json": manifest, "units.cjs": "console.log('LOCAL_UNITS ' + JSON.stringify(process.argv.slice(2)))",
      ".github/workflows/ci.yml": linuxOnlyCiYml, "tools/gh": gh,
      "src/native.test.ts": "// macOS-only test fixture", "src/common.test.ts": "// portable test fixture" }, { "src/code.ts": "export {};" });
    // Executable mode is part of this fixture's candidate, so it remains clean for CI reuse.
    chmodSync(join(at, "tools/gh"), 0o755);
    gitIn(at, "add", "."); gitIn(at, "commit", "-qm", "executable fixture");
    const env = { ...LOCAL_TAGS, PATH: `${join(at, "tools")}:${process.env.PATH}` };
    const normal = execFileSync(process.execPath, [script, "--base", base], { cwd: at, env, encoding: "utf8" });
    expect(normal).toContain("unit suite reused:");
    if (process.platform === "darwin") expect(normal).toContain('LOCAL_UNITS ["--run","--reporter=dot","--maxWorkers=8","src/native.test.ts"]');
    else expect(normal).not.toContain("LOCAL_UNITS");
    const full = execFileSync(process.execPath, [script, "--base", base, "--full"], { cwd: at, env, encoding: "utf8" });
    expect(full).not.toContain("unit suite reused:");
    expect(full).toContain('LOCAL_UNITS ["--run","--reporter=dot","--maxWorkers=8"]');
  });
});
