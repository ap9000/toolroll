import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hooked } from "../test/pre-push-fixture.js";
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
      "review-lint", "clean-gates", "gate-changes", "deploy-git", "install-pre-push", "build-copies", "journey-words"].map(name => `scripts/${name}.mjs`);
    const base = repoWith(repo, {
      ...Object.fromEntries(judges.map(path => [path, readFileSync(path, "utf8")])),
      ".github/workflows/wire-budgets.yml": readFileSync(".github/workflows/wire-budgets.yml", "utf8"),
      ".githooks/pre-push": readFileSync(".githooks/pre-push", "utf8"),
      "CHANGELOG.md": "## 1.0.0\n",
      "scripts/gate-files.json": '{"gates":[{"path":"scripts/review-baseline.json"}]}',
      "scripts/review-baseline.json": '{"clock":{},"reads":{}}',
      "package.json": JSON.stringify({ scripts: { "test:perf:wire": "node wire.mjs", "build:dist": "mkdir dist", "test:perf:size": "node wire.mjs" } }),
      "scripts/speed-budget.mjs": "import '../wire.mjs';",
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
      cpSync(join("node_modules", name), join(repo, "shared", name), { recursive: true });
    }
    symlinkSync("shared", join(repo, "node_modules"), "dir");
    git("checkout", "-q", "--detach", base);
    const config = join(repo, ".git/config"), before = readFileSync(config);
    const install = () => spawnSync(process.execPath, [script, ".git"], { cwd: repo, encoding: "utf8" });
    expect(install().status).toBe(0);
    expect(lstatSync(join(repo, ".git/hooks/toolroll-pre-push/node_modules")).isDirectory()).toBe(true);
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
    const disclosed = git("rev-parse", "HEAD");
    expect(push(send(disclosed)).status).toBe(0);
    git("commit", "--amend", "-qm", "Reword without disclosure");
    const reworded = git("rev-parse", "HEAD");
    const missing = push(send(reworded, disclosed));
    expect(missing.status).toBe(1);
    expect(missing.stdout).toContain("FAIL Gate-change");
    expect(missing.stdout).toContain("FAIL Review baseline");
    expect(push(send(disclosed, reworded)).status).toBe(0);
    git("checkout", "-q", "--detach", disclosed);
    writeFileSync(join(repo, "tui/main.rs"), "fn main() {}");
    git("add", "tui/main.rs");
    git("commit", "-qm", "Rust");
    const tip = git("rev-parse", "HEAD");
    const rust = push(send(tip));
    expect(rust.status).toBe(1);
    expect(rust.stderr).toContain("cargo");
    expect(push(send(tip, disclosed)).stderr).toContain("cargo");
    mkdirSync(join(repo, "src/browser"));
    writeFileSync(join(repo, "src/browser/page.ts"), "export const n = 1;");
    writeFileSync(join(repo, "package.json"), "{}");
    git("add", "src/browser/page.ts", "package.json");
    git("commit", "-qm", "Browser");
    const upstream = git("rev-parse", "HEAD");
    const wire = push(send(upstream, tip));
    expect(wire.stdout).toContain("PASS Wire budgets");
    expect(wire.status).toBe(0);
    git("restore", "CHANGELOG.md", "scripts/pre-push.mjs");
    git("checkout", "-q", "--detach", base);
    writeFileSync(join(repo, "README.md"), "Docs");
    git("add", "README.md");
    git("commit", "-qm", "Docs only");
    const docs = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", upstream);
    git("rebase", "-q", upstream);
    const rebased = push(send(git("rev-parse", "HEAD"), docs));
    expect(rebased.stdout).not.toMatch(/Wire budgets|Rust format/);
    expect(rebased.status).toBe(0);

    git("checkout", "-q", "--detach", upstream);
    git("commit", "--allow-empty", "-qm", "No tree changes");
    const empty = git("rev-parse", "HEAD");
    git("checkout", "-q", base, "--", "scripts/review-baseline.json", "src/example.ts");
    git("commit", "-qm", "Lower the clock count on main");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    const stale = push(send(empty, upstream));
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("src/example.ts");
    expect(readFileSync(config)).toEqual(before);
  } finally { rmSync(repo, { recursive: true }); }
});

test("only the build copy named beside the hook goes unchecked, by the address Git really sends to", () => {
  const { repo, dir, beside, commit, ask } = hooked();
  commit({ "gate.txt": "loose" }, "Change a gate");
  const copy = "builder:copies/repo.git", name = (...lines: string[]) => { writeFileSync(join(beside, "toolroll-build-copies"), lines.map(line => line + "\n").join("")); };
  const checked = (address: string) => expect(ask(address), address).toMatchObject({ status: 1, stdout: expect.stringContaining("FAIL Gate-change") });
  // Nothing is named yet.
  checked(copy);
  // GitHub, even when somebody names it.
  const github = ["https://github.com/someone/project.git", "git@github.com:someone/project.git", "ssh://git@github.com/someone/project.git"];
  name(copy, ...github);
  github.forEach(checked);
  expect(ask(copy)).toMatchObject({ status: 0, stdout: "SKIP Pre-push checks. This push goes to a build copy named in toolroll-build-copies, not to GitHub.\n" });
  // An address nobody named, or almost the named one, gets as far as the check, which here has no main to compare with.
  const main = gitIn(repo, "rev-parse", "refs/remotes/origin/main");
  gitIn(repo, "update-ref", "-d", "refs/remotes/origin/main");
  for (const address of [
    "https://example.com/project.git", "", `${copy}/`, ` ${copy}`, "builder:copies/repo", "Builder:copies/repo.git", "other@builder:copies/repo.git",
    "ssh://builder/copies/repo.git", `https://example.com/?${copy}`, "builder:copies/repo.git.example.com:x",
  ]) expect(ask(address), address).toMatchObject({ status: 1, stdout: "", stderr: expect.stringContaining("no origin/main to compare with") });
  gitIn(repo, "update-ref", "refs/remotes/origin/main", main);

  // An address can be typed as the copy's and still be sent elsewhere.
  const elsewhere = join(dir, "elsewhere.git"), named = join(dir, "named.git");
  for (const path of [elsewhere, named]) gitIn(dir, "init", "-q", "--bare", path);
  name(named);
  const push = () => spawnSync("git", ["push", named, "HEAD:refs/heads/x"], { cwd: repo, encoding: "utf8" });
  expect(push()).toMatchObject({ status: 0, stdout: expect.stringContaining("SKIP Pre-push checks") });
  gitIn(repo, "config", `url.${elsewhere}.pushInsteadOf`, named);
  expect(push()).toMatchObject({ status: 1, stdout: expect.stringContaining("FAIL Gate-change") });
}, 60_000);

test("Rust checks use the pushed models and fixtures and reuse one build folder", () => {
  const { repo, dir, commit, ask } = hooked();
  const fixture = "test/fixtures/engine-api/message.json", model = "tui/model.rs";
  const cargo = join(dir, "cargo");
  writeFileSync(cargo, `#!/bin/sh
set -eu
case "$*" in
  "fmt --all --check") exit 0 ;;
  "clippy --locked --workspace --all-targets -- -D warnings")
    test -f model.rs
    grep -qx shared ../src/cli-help.ts
    grep -qx data ../test/fixtures/new-input
    mkdir -p "$CARGO_TARGET_DIR"
    touch "$CARGO_TARGET_DIR/checked" ;;
  "test --locked --workspace")
    test -f "$CARGO_TARGET_DIR/checked"
    rm "$CARGO_TARGET_DIR/checked"
    grep -qx '{}' ../${fixture} ;;
  *) exit 9 ;;
esac
`, { mode: 0o755 });
  const run = () => ask("https://example.com/project.git", ["env", `PATH=${dir}:${process.env["PATH"]}`, join(repo, ".git/hooks/pre-push")]);
  commit({ "tui/Cargo.toml": "[workspace]\n", [fixture]: "{}" }, "Workspace");
  gitIn(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  commit({ [fixture]: "[]" }, "Change only a fixture");
  writeFileSync(join(repo, model), "");
  expect(run()).toMatchObject({ status: 1, stdout: expect.stringContaining("FAIL Rust clippy") });
  commit({ [model]: "", "src/cli-help.ts": "shared", "test/fixtures/new-input": "data" }, "Add the missing model");
  writeFileSync(join(repo, fixture), "{}");
  const bad = run();
  expect(bad).toMatchObject({ status: 1, stdout: expect.stringContaining("FAIL Rust tests") });
  const folder = bad.stdout.match(/^Rust build folder: (.+)$/m)?.[1];
  expect(folder && existsSync(folder)).toBe(true);
  commit({ [fixture]: "{}" }, "Match the model");
  gitIn(repo, "update-ref", "refs/remotes/origin/main", "HEAD");
  commit({ [model]: 'const HELP: &str = include_str!("../src/cli-help.ts");\n' }, "Rust only");
  writeFileSync(join(repo, "src/cli-help.ts"), "uncommitted");
  expect(run()).toMatchObject({ status: 0, stdout: expect.stringContaining(`Rust build folder: ${folder}\n`) });
});

test("a word an iPhone journey still looks for can't leave the app, whichever of the two the push changes", () => {
  const { commit, ask } = hooked(), address = "https://example.com/project.git", screen = "ios/ToolrollCompanion/Inbox.swift", journey = "ios/ToolrollCompanionUITests/InboxJourney.swift";
  const shows = (words: string) => `struct Inbox: View { var body: some View { Button("${words}") {} } }\n`;
  const taps = (words: string) => `final class InboxJourney: XCTestCase {\n    func testReview() { app.buttons["${words}"].tap() }\n}\n`;
  commit({ [screen]: shows("Review all"), [journey]: taps("Review all") }, "A screen and its journey");
  expect(ask(address)).toMatchObject({ status: 0, stdout: expect.stringContaining("PASS iPhone journeys' words") });
  commit({ [screen]: shows("Decide all") }, "New words");
  expect(ask(address)).toMatchObject({ status: 1, stderr: expect.stringContaining(`${journey}:2 looks for “Review all”, which is no longer anywhere`) });
  commit({ [journey]: taps("Decide all") }, "The journey says them too");
  expect(ask(address).status).toBe(0);
}, 60_000);

test("a push that can't be checked is refused with the reason, and an outdated hook says so", () => {
  const { repo, beside, commit, ask, wireRuns } = hooked(), address = "https://example.com/project.git";
  const note = (names: string) => `NOTE This hook's own copies differ from main's: ${names}. Refresh them as in "Before pushing" in CONTRIBUTING.md.\n`;
  commit({ "gate.txt": "loose" }, "Change a gate");
  expect(ask(address).stdout).not.toContain("NOTE");
  writeFileSync(join(beside, "toolroll-pre-push/check-part.mjs"), "// older\n");
  expect(ask(address)).toMatchObject({ status: 1, stdout: expect.stringContaining(note("check-part.mjs")) });
  const runs = wireRuns();
  if (process.platform === "darwin") {
    // It can't write beside the hook, as inside Toolroll's guard, but nothing else says that this is the guard.
    const half = ask(address, ["/usr/bin/sandbox-exec", "-p", `(version 1)(allow default)(deny file-write* (subpath ${JSON.stringify(realpathSync(beside))}))`, join(beside, "pre-push")]);
    expect(half).toMatchObject({ status: 1, stderr: expect.stringContaining("it isn't inside Toolroll's guard") });
  }
  gitIn(repo, "update-ref", "-d", "refs/remotes/origin/main");
  expect(ask(address)).toMatchObject({ status: 1, stderr: expect.stringContaining("This clone has no origin/main to compare with. Run git fetch origin main") });
  expect(wireRuns()).toBe(runs);
}, 60_000);
