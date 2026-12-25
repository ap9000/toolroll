// A synthetic lane, a linked worktree and two stand-ins. No browser or live account.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkedEnv, here, ownRoot } from "./e2e-kit.mjs";
import { isolatedEnvironment } from "./isolated-env.mjs";

const evidence = join(here, "evidence");
mkdirSync(evidence, { recursive: true });
const root = mkdtempSync(join(evidence, "worker-preflight-"));
try {
  ownRoot(root);
  const { env, bin } = isolatedEnvironment({ root });
  const repo = join(root, "project"), lane = join(root, "worker");
  const call = (cwd, program, args) => spawnSync(program, args, {
    cwd, encoding: "utf8", timeout: 6000, killSignal: "SIGKILL", env: checkedEnv(env),
  });
  const git = (cwd, ...args) => {
    const result = call(cwd, "git", args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const file = (path, text, mode = 0o644) => writeFileSync(path, text, { mode });
  const sentinel = "private-journey-value";
  const script = join(here, "scripts/worker-preflight.mjs");
  let slowest = 0;
  const run = (code, args = [], cwd = lane) => {
    const start = performance.now();
    const result = call(cwd, process.execPath, [script, ...args]);
    slowest = Math.max(slowest, performance.now() - start);
    assert.ok(!(result.stdout + result.stderr).includes(sentinel));
    assert.equal(result.status, code, result.error?.code ?? (result.stderr || result.stdout));
    assert.equal(result.stderr, "");
    return result.stdout;
  };
  const check = (failures, ...args) => {
    const output = run(failures.length ? 1 : 0, ["--json", "--root", lane, "--branch", "lane/work", ...args]);
    const { ok, checks } = JSON.parse(output);
    assert.equal(ok, failures.length === 0);
    assert.deepEqual(checks.filter(row => !row.ok).map(row => row.id), failures, output);
    if (ok) assert.ok(checks.some(row => row.id === "sign-in" && row.ok));
    return checks.find(row => row.id === "sign-in")?.message;
  };
  assert.equal(JSON.parse(run(2, ["--json", "--bad", sentinel], root)).ok, false);
  run(2, ["--branch", "lane/work", "--branch", sentinel], root);

  // Only the disposable fixture has a Git history. Its check tools must never run.
  git(root, "init", "-q", "-b", "main", repo);
  file(join(repo, ".gitignore"), "node_modules/\n");
  file(join(repo, "package.json"), JSON.stringify({
    name: "toolroll", devDependencies: { vitest: "1", typescript: "1" },
    scripts: { test: "vitest run", typecheck: "tsc --noEmit" },
  }));
  for (const name of ["tsconfig.json", "tsconfig.browser.json", "tsconfig.test.json", "vitest.config.ts"]) file(join(repo, name), "{}");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture", "commit", "-qm", "Fixture");
  const base = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-q", "-b", "lane/work", lane);
  const index = git(lane, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const before = readFileSync(index);
  const modules = join(lane, "node_modules");
  for (const name of ["vitest", "typescript", ".bin"]) mkdirSync(join(modules, name), { recursive: true });
  for (const name of ["vitest", "typescript"]) file(join(modules, name, "package.json"), "{}");
  const trap = join(root, "unexpected");
  for (const name of ["tsc", "vitest"]) file(join(modules, ".bin", name), `#!/bin/sh\n: > "${trap}"\n`, 0o755);
  git(repo, "config", "core.fsmonitor", `touch "${trap}"`);
  const stub = (name, args, reply) => file(join(bin, name), `#!/bin/sh
[ "$*" = "${args}" ] || { : > "${trap}"; exit 9; }
echo "${sentinel}" >&2
${reply}
`, 0o755);
  stub("codex", "login status", "echo 'Logged in using ChatGPT' >&2");
  check([], "--base", base);
  assert.deepEqual(readFileSync(index), before);
  assert.equal(JSON.parse(run(1, ["--root", lane, "--branch", "lane/work", "--json"], repo)).checks[0].ok, false);
  run(1, ["--root", lane, "--branch", sentinel]);
  check(["base", "disk"], "--base", "0".repeat(40), "--min-free-gib", "999999");
  stub("claude", "auth status --json", `echo '{"loggedIn":true,"authMethod":"claude.ai","token":"${sentinel}"}'`);
  check([], "--agent", "claude");
  stub("codex", "login status", "echo 'Not logged in' >&2; exit 1");
  assert.match(check(["sign-in"]), /Sign in with codex login/);
  stub("codex", "login status", "echo 'unknown'");
  assert.match(run(1, ["--root", lane, "--branch", "lane/work"]), /Could not confirm the codex account/);
  stub("codex", "login status", "trap '' TERM; while :; do :; done");
  assert.match(check(["sign-in"]), /timed out/);
  rmSync(join(bin, "codex"));
  assert.match(check(["sign-in"]), /Install codex/);
  stub("codex", "login status", "echo 'Logged in using ChatGPT'");
  const alias = join(root, "modules");
  symlinkSync(modules, alias);
  run(0, ["--root", `${alias}/..`, "--branch", "lane/work", "--base", base]);
  git(repo, "config", "--unset", "core.fsmonitor");
  git(lane, "switch", "--detach", "-q");
  check(["branch"]);
  git(lane, "switch", "-q", "lane/work");
  git(repo, "config", "filter.fixture.clean", `touch "${trap}"; cat`);
  file(join(repo, ".git/info/attributes"), "tsconfig.json filter=fixture\n");
  file(join(lane, "tsconfig.json"), "{ }");
  check(["tree"]);
  rmSync(join(repo, ".git/info/attributes"));
  file(join(lane, "tsconfig.json"), "{}");
  file(join(lane, sentinel), "untracked");
  check(["tree"]);
  git(lane, "add", sentinel);
  check(["tree"]);
  rmSync(join(modules, "vitest", "package.json"));
  rmSync(join(modules, ".bin/tsc"));
  check(["tree", "dependencies", "checks"]);
  file(join(lane, ".git"), "gitdir: ../project/.git\n");
  check(["git", "dependencies", "checks"]);
  assert.ok(!existsSync(trap));
  console.log(`Worker preflight journey passed. Slowest call took ${Math.ceil(slowest)} ms.`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
