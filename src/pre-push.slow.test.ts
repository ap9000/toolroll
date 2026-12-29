import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn, repoWith } from "../test/release-check-fixture.js";
import { expect, test } from "vitest";

test("the installed hook judges every pushed branch with main's files, independent of the checkout", () => {
  const repo = mkdtempSync(join(tmpdir(), "toolroll-pre-push-"));
  const script = join(repo, "scripts/install-pre-push.mjs");
  const hook = join(repo, ".git/hooks/pre-push");
  const git = (...args: string[]) => gitIn(repo, ...args);
  const zero = "0".repeat(40);
  const push = (input: string) => spawnSync(hook, [], { cwd: repo, input, encoding: "utf8" });
  try {
    const judges = ["pre-push", "check-part", "gate-premerge", "quick-check", "guard-checks",
      "review-lint", "clean-gates", "gate-changes", "deploy-git", "install-pre-push"].map(name => `scripts/${name}.mjs`);
    const base = repoWith(repo, {
      ...Object.fromEntries(judges.map(path => [path, readFileSync(path, "utf8")])),
      ".github/workflows/wire-budgets.yml": readFileSync(".github/workflows/wire-budgets.yml", "utf8"),
      ".githooks/pre-push": readFileSync(".githooks/pre-push", "utf8"),
      "CHANGELOG.md": "## 1.0.0\n",
      "scripts/gate-files.json": '{"gates":[]}',
      "scripts/review-baseline.json": '{"clock":{},"reads":{}}',
      "package.json": JSON.stringify({ scripts: { "test:perf:wire": "node wire.mjs" } }),
      "wire.mjs": [
        'import { readFileSync } from "node:fs";',
        'readFileSync("tui/Cargo.toml");',
        'if (readFileSync("src/browser/page.ts", "utf8") !== "export const n = 1;") process.exitCode = 1;',
      ].join("\n"),
      "tui/Cargo.toml": "[workspace]\n",
      "src/example.ts": "export const n = 0;",
    }, {
      "scripts/pre-push.mjs": 'throw Error("candidate judge ran");',
      "scripts/review-baseline.json": '{"clock":{"src/example.ts":1},"reads":{}}',
      "src/example.ts": "export const n = Date.now();",
    });
    git("update-ref", "refs/remotes/origin/main", base);
    const head = git("rev-parse", "HEAD");
    for (const name of ["typescript-parser", "yaml"]) {
      cpSync(join("node_modules", name), join(repo, "node_modules", name), { recursive: true });
    }
    git("checkout", "-q", "--detach", base);
    const config = join(repo, ".git/config"), before = readFileSync(config);
    const install = () => spawnSync(process.execPath, [script, ".git"], { cwd: repo, encoding: "utf8" });
    expect(install().status).toBe(0);
    expect(readFileSync(config)).toEqual(before);
    expect(install().status).not.toBe(0);
    const send = (id: string, remote = zero) => `refs/heads/topic ${id} refs/heads/topic ${remote}\n`;
    const failed = push(send(base) + send(head, base));
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("scripts/review-baseline.json");
    expect(failed.stderr).toContain("src/example.ts:1");
    writeFileSync(join(repo, "CHANGELOG.md"), "## Unreleased\n- broken");
    writeFileSync(join(repo, "scripts/pre-push.mjs"), 'throw Error("dirty judge ran");');
    expect(push(`(delete) ${zero} refs/heads/old ${head}\nrefs/tags/x ${head} refs/tags/x ${zero}\n`).status).toBe(0);
    expect(push(send(base)).status).toBe(0);
    expect(push("bad input\n").status).toBe(1);
    git("checkout", "-q", head, "--", "scripts/review-baseline.json", "src/example.ts");
    git("commit", "-qm", "Disclose\n\nGate-change: scripts/review-baseline.json — fixture allowance");
    expect(push(send(git("rev-parse", "HEAD"))).status).toBe(0);
    writeFileSync(join(repo, "tui/main.rs"), "fn main() {}");
    git("add", "tui/main.rs");
    git("commit", "-qm", "Rust");
    const tip = git("rev-parse", "HEAD");
    const rust = push(send(tip));
    expect(rust.status).toBe(1);
    expect(rust.stderr).toContain("cargo");
    expect(push(send(base, tip)).stderr).toContain("cargo");
    mkdirSync(join(repo, "src/browser"));
    writeFileSync(join(repo, "src/browser/page.ts"), "export const n = 1;");
    writeFileSync(join(repo, "package.json"), "{}");
    git("add", "src/browser/page.ts", "package.json");
    git("commit", "-qm", "Browser");
    const wire = push(send(git("rev-parse", "HEAD"), tip));
    expect(wire.stdout).toContain("PASS Wire budgets");
    expect(wire.status).toBe(0);
    expect(readFileSync(config)).toEqual(before);
  } finally { rmSync(repo, { recursive: true }); }
});
