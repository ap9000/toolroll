/**
 * The CI unit suite's shards (scripts/ci-shards.mjs, docs/plans/pipeline-speed.md part A): a required "node N ·
 * ubuntu-latest" check passes only when every shard's own Vitest report passed, its counts agree with its results, it
 * executed tests, it skipped only what the trusted base allows, and together the shards ran every test file the include
 * policy finds exactly once. Each way a shard set can fall short is one row (Codex review round 1, finding 1).
 */
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { INCLUDE, inventory, laneFiles, LANES, linuxSkipsProblem, macPrFiles, NATIVE_PROBES, readReport, reportsIn, shardsProblem } from "../scripts/ci-shards.mjs";
import { FILE_OVERHEAD_SECONDS, medianTimes, planShards, readTimings } from "../scripts/ci-timings.mjs";
import { assessBudget, measuredFiles, renderBudget, readBudget } from "../scripts/ci-budget.mjs";
import { gitIn } from "../test/release-check-fixture.js";

const scratch = mkdtempSync(join(tmpdir(), "ci-shards-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const root = join(scratch, "candidate"), base = join(scratch, "base");
const write = (at: string, file: string, text: string) => { mkdirSync(join(at, file, ".."), { recursive: true }); writeFileSync(join(at, file), text); };
// The base revision: a file that may skip (it says so), and one that never does.
write(base, "src/a.test.ts", "test('a', () => {});\n");
write(base, "src/native.test.ts", "test.skipIf(process.platform !== 'linux')('native', () => {});\n");
write(base, "test/attacks/d.test.ts", "test('d', () => {});\n");

type Assertion = { status: string };
type FileResult = { name: string; status: string; assertionResults: Assertion[] };
const file = (name: string, passed = 2, skipped = 0, status = passed > 0 ? "passed" : "skipped"): FileResult =>
  ({ name: join(root, name), status, assertionResults: [...Array(passed).fill({ status: "passed" }), ...Array(skipped).fill({ status: "skipped" })] });
const report = (files: FileResult[], extra: Record<string, unknown> = {}) => {
  const all = files.flatMap(one => one.assertionResults);
  return { success: true, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: all.length, numPassedTests: all.filter(one => one.status === "passed").length,
    numPendingTests: all.filter(one => one.status !== "passed").length, numTodoTests: 0, testResults: files, ...extra };
};
const listed = ["src/a.test.ts", "src/b.test.ts", "src/native.test.ts", "test/attacks/d.test.ts"];
const good = () => new Map<number, unknown>([[1, report([file("src/a.test.ts"), file("src/native.test.ts", 1, 3)])], [2, report([file("src/b.test.ts"), file("test/attacks/d.test.ts")])]]);
const problem = (reports: Map<number, unknown>, files = listed) => shardsProblem(reports, files, { shards: 2, root, base }) as string | null;
const swap = (at: number, value: unknown) => { const reports = good(); reports.set(at, value); return reports; };

describe("pipeline-speed A: the shards' join", () => {
  test("every shard's report stands and every file ran once: the join passes", () => {
    expect(problem(good())).toBeNull();
  });

  test.each([
    // Codex's reproduction: reports whose every test was skipped passed with zero tests executed.
    ["every shard skipped everything", () => new Map<number, unknown>([[1, report([file("src/a.test.ts", 0, 2), file("src/native.test.ts", 0, 1)])], [2, report([file("src/b.test.ts", 0, 1), file("test/attacks/d.test.ts", 0, 1)])]]), /never skips one|executed no tests/],
    ["a shard executed nothing (its files' skips allowed)", () => swap(1, report([file("src/native.test.ts", 0, 3)])), /executed no tests/],
    ["a report with every count zero and no results", () => swap(2, { success: true, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: 0, numPassedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] }), /executed no tests/],
    ["a file with no tests", () => swap(2, report([file("src/b.test.ts", 0, 0, "passed"), file("test/attacks/d.test.ts")])), /reports no tests/],
    ["a total that isn't its results", () => swap(2, report([file("src/b.test.ts"), file("test/attacks/d.test.ts")], { numTotalTests: 40 })), /says 40 tests/],
    ["a passed count that isn't its results", () => swap(2, report([file("src/b.test.ts"), file("test/attacks/d.test.ts")], { numPassedTests: 9 })), /says 9 passed/],
    ["a skipped count that isn't its results", () => swap(1, report([file("src/a.test.ts"), file("src/native.test.ts", 1, 3)], { numPendingTests: 0 })), /says 0 skipped/],
    ["a test the base always ran, now skipped", () => swap(2, report([file("src/b.test.ts"), file("test/attacks/d.test.ts", 1, 1)])), /d\.test\.ts skipped 1 test, and the base revision's copy of it never skips one/],
    ["a failed test", () => swap(2, report([file("src/b.test.ts"), { ...file("test/attacks/d.test.ts"), assertionResults: [{ status: "failed" }] }])), /has a test that failed/],
    ["a report that didn't pass", () => swap(2, { ...report([file("src/b.test.ts"), file("test/attacks/d.test.ts")]), success: false }), /didn't pass/],
    ["a failed suite", () => swap(2, { ...report([file("src/b.test.ts"), file("test/attacks/d.test.ts")]), numFailedTestSuites: 1 }), /numFailedTestSuites 1/],
    ["a file outside the checkout", () => swap(2, report([file("src/b.test.ts"), { ...file("x"), name: "/elsewhere/test/attacks/d.test.ts" }])), /outside the checkout/],
    ["a relative file name", () => swap(2, report([file("src/b.test.ts"), { ...file("x"), name: "test/attacks/d.test.ts" }])), /outside the checkout/],
    ["an unreadable report", () => swap(2, null), /can't be read/],
    ["not a Vitest report", () => swap(2, { files: [] }), /isn't a Vitest JSON report/],
    ["a shard gave no report", () => { const reports = good(); reports.delete(2); return reports; }, /shard 2\/2 gave no report/],
    ["a report for a shard that doesn't exist", () => { const reports = good(); reports.set(3, report([file("src/b.test.ts")])); return reports; }, /shard 3 of 2/],
    ["a file ran in no shard", () => swap(1, report([file("src/a.test.ts")])), /src\/native\.test\.ts/],
    ["a file ran in two shards", () => swap(2, report([file("src/b.test.ts"), file("test/attacks/d.test.ts"), file("src/a.test.ts")])), /ran in shards 1 and 2/],
    ["a shard ran a file the policy doesn't find", () => swap(2, report([file("src/b.test.ts"), file("test/attacks/d.test.ts"), file("src/elsewhere.test.ts")])), /doesn't find here/],
  ])("%s: the join fails", (_, make, why) => {
    expect(problem(make())).toMatch(why);
  });

  test("a new file may skip (it takes no coverage the base had); a file the base may skip may skip", () => {
    expect(readReport(report([file("src/b.test.ts", 1, 2)]), { root, base })).toMatchObject({ ok: true, tests: { passed: 1, notRun: 2 } });
    expect(readReport(report([file("src/native.test.ts", 1, 5)]), { root, base })).toMatchObject({ ok: true });
  });

  test("test-matrix: on a lane that requires its platform's native attacks, a native probe gives a file no permission to skip", () => {
    // The base's attack files: one that skips only through Seatbelt, one through the OS fence or Codex's sandbox, one
    // through the OS fence and a plain platform skip.
    write(base, "test/attacks/seatbelt.test.ts", "test('native', ctx => { needs(ctx, seatbelt()); });\n");
    write(base, "test/attacks/fence.test.ts", "test('native', ctx => { needs( ctx , osFence() ); });\ntest('codex', ctx => { needs(ctx, codexSandbox()); });\n");
    write(base, "test/attacks/linux.test.ts", "test('native', ctx => { ctx.skip(process.platform !== 'linux', 'not Linux'); needs(ctx, osFence()); });\n");
    const read = (name: string, native?: string) => readReport(report([file(name, 1, 1)]), { root, base, native });
    // Without a native policy every one of them may skip, as before.
    for (const name of ["test/attacks/seatbelt.test.ts", "test/attacks/fence.test.ts", "test/attacks/linux.test.ts"]) expect(read(name), name).toMatchObject({ ok: true });
    // On macOS: Seatbelt is required; a file that can still skip some other way (Codex, a platform skip) may.
    expect(read("test/attacks/seatbelt.test.ts", "darwin")).toMatchObject({ ok: false, problem: expect.stringContaining("but through a native darwin probe, which this lane requires") });
    expect(read("test/attacks/fence.test.ts", "darwin")).toMatchObject({ ok: true });
    expect(read("test/attacks/linux.test.ts", "darwin")).toMatchObject({ ok: true });
    // On Linux: Seatbelt there is "not macOS", a skip it may take; the OS fence is required.
    expect(read("test/attacks/seatbelt.test.ts", "linux")).toMatchObject({ ok: true });
    write(base, "test/attacks/bwrap.test.ts", "test('native', ctx => { needs(ctx, osFence()); });\n");
    expect(read("test/attacks/bwrap.test.ts", "linux")).toMatchObject({ ok: false, problem: expect.stringContaining("native linux probe") });
    // An unknown platform is no policy at all: the join fails.
    expect(shardsProblem(good(), listed, { shards: 2, root, base, native: "win32" })).toMatch(/no native policy for win32/);
    expect(shardsProblem(good(), listed, { shards: 2, root, base, native: "darwin" })).toBeNull();
  });

  test("no shard count or an empty inventory: the join fails", () => {
    expect(shardsProblem(good(), listed, { shards: 0, root, base })).toMatch(/no shard count/);
    expect(problem(good(), [])).toMatch(/finds no test files/);
  });

  test("the include policy is vitest.config.ts's, and finds exactly its files without following a symlinked folder", () => {
    const config = readFileSync(join(import.meta.dirname, "..", "vitest.config.ts"), "utf8");
    // The whole suite, unless TOOLROLL_TEST_LANE names a lane: then exactly that lane's files.
    expect(JSON.parse(/include:[^\[]*\?\s*(\[[^\]]*\])/.exec(config)![1]!.replace(/'/g, "\""))).toEqual(INCLUDE);
    expect(config).toContain(`: laneFiles(import.meta.dirname, lane),`);
    const tree = join(scratch, "tree");
    for (const one of ["src/a.test.ts", "src/deep/b.test.ts", "src/helper.ts", "test/attacks/c.test.ts", "test/other.test.ts", "src/node_modules/x.test.ts"]) write(tree, one, "");
    mkdirSync(join(scratch, "outside"), { recursive: true });
    write(scratch, "outside/e.test.ts", "");
    symlinkSync(join(scratch, "outside"), join(tree, "src", "linked"));
    expect(inventory(tree)).toEqual(["src/a.test.ts", "src/deep/b.test.ts", "test/attacks/c.test.ts"]);
    // An existing manifest, including a link, must never redirect the trusted planner's write.
    const target = join(scratch, "outside/e.test.ts");
    symlinkSync(target, join(tree, ".macos-pr.json"));
    const plan = spawnSync(process.execPath, [join(REPO, "scripts/ci-timings.mjs"), "plan-macos-pr", tree, base], { encoding: "utf8" });
    expect(plan.status).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("");
  });

  test("the reports' folder holds exactly one report per shard folder of this Node version, nothing else", () => {
    const folder = (name: string) => { const at = join(scratch, name); mkdirSync(at, { recursive: true }); return at; };
    const ok = folder("shards-ok");
    write(ok, "shard-22-1/shard-report.json", JSON.stringify(report([file("src/a.test.ts")])));
    write(ok, "shard-22-2/shard-report.json", "not json");
    const read = reportsIn(ok, "22");
    expect([...read.keys()].sort()).toEqual([1, 2]);
    expect(read.get(2)).toBeNull();
    const other = folder("shards-other");
    write(other, "shard-24-1/shard-report.json", "{}");
    expect(() => reportsIn(other, "22")).toThrow(/unexpected shard-24-1/);
    const extra = folder("shards-extra");
    write(extra, "shard-22-1/shard-report.json", "{}");
    write(extra, "shard-22-1/summary.json", "{}");
    expect(() => reportsIn(extra, "22")).toThrow(/exactly one shard-report.json/);
    const loose = folder("shards-loose");
    write(loose, "forged.json", "{}");
    expect(() => reportsIn(loose, "22")).toThrow(/unexpected forged\.json/);
  });
});

const REPO = join(import.meta.dirname, "..");

describe("ci-speed item 3: the macOS lane", () => {
  test("a file is in by its area, by the smoke list, or because its text names something platform-specific; nothing else", () => {
    const tree = join(scratch, "lane");
    write(tree, "src/agent-fence-x.test.ts", "test('x', () => {});\n");
    write(tree, "src/plain.test.ts", "test('plain', () => {});\n");
    write(tree, "src/branches.test.ts", "test.skipIf(process.platform === 'linux')('mac', () => {});\n");
    write(tree, "src/launch.test.ts", "// writes a LaunchAgent plist\n");
    write(tree, "src/store.test.ts", "test('store', () => {});\n");
    write(tree, "test/attacks/fence-y.test.ts", "test('y', () => {});\n");
    write(tree, "test/attacks/release-z.test.ts", "test('z', () => {});\n");
    write(tree, "test/attacks/release-native.test.ts", "test('n', ctx => { needs(ctx, seatbelt()); });\n");
    expect(laneFiles(tree, "macos")).toEqual(["src/agent-fence-x.test.ts", "src/branches.test.ts", "src/launch.test.ts", "src/store.test.ts", "test/attacks/fence-y.test.ts", "test/attacks/release-native.test.ts"]);
    expect(() => laneFiles(tree, "windows")).toThrow(/no lane windows/);
  });

  test("in this checkout: every macOS native attack, the fences, launchd, the desktop app, linking, installing and git views are in the lane", () => {
    const lane = laneFiles(REPO, "macos");
    const all = inventory(REPO);
    // A test the macOS shards must run (TOOLROLL_REQUIRE_NATIVE=darwin) can never fall out: every file that probes
    // Seatbelt or the OS fence is in, by its text, whatever its name.
    const native = all.filter(file => new RegExp(NATIVE_PROBES.darwin.source).test(readFileSync(join(REPO, file), "utf8")));
    expect(native.length).toBeGreaterThan(5);
    expect(native.filter(file => !lane.includes(file))).toEqual([]);
    for (const file of ["src/agent-fence.slow.test.ts", "src/fenced-commands.slow.test.ts", "src/daemon.test.ts", "src/toolroll-update.recovery.slow.test.ts", "src/link.test.ts", "src/install-method.test.ts",
      "src/up.slow.test.ts", "src/worktree.slow.test.ts", "src/teardown-git.test.ts", "src/toolroll-update.slow.test.ts", "test/attacks/fence-apple-events.test.ts", "test/attacks/fence-keychain.test.ts",
      "test/attacks/checkout-git-view-binding.test.ts", "test/attacks/release-carry.test.ts"]) expect(lane, file).toContain(file);
    // Every listed path and smoke file still names something here: a renamed file can't leave a dead entry behind.
    for (const pattern of LANES.macos.paths) expect(all.some(file => pattern.test(file)), String(pattern)).toBe(true);
    for (const file of LANES.macos.smoke) expect(all, file).toContain(file);
    // It is a lane, not the suite: the release policy's own attacks run on Linux only.
    expect(lane).not.toContain("test/attacks/auto-approve-green.test.ts");
    expect(lane.length).toBeLessThan(all.length / 2);
  });

  test("macos-pr follows host decisions and capabilities, independent of names and fixtures", () => {
    const tree = join(scratch, "pr-policy");
    const inside = [
      "process.platform /* host */ === 'darwin'", '"linux" !== os.platform()', "platform() == 'linux'", "`uses ${process.platform === 'darwin' ? a : b}`",
      "if (macosFenceAvailable()) {}", "if (INSIDE_FENCE) {}", "if (cameraAvailable()) {}",
      "test.skipIf(process.platform === 'win32' || !native)", "describe.runIf(hasKey)", "ctx.skip(reason)", "test(name, { skip: !supported }, run)",
      "needs(t, osFence())", "needs (testContext, seatbelt())", "needs(context(), osFence())",
      "needs(ctx, seatbelt())", "needs(ctx, osFence())", "needs(ctx, codexSandbox())",
    ];
    const outside = [
      "// process.platform === 'darwin'", "/* macosFenceAvailable() */", "run({ platform: 'darwin' })",
      "test.skipIf(process.platform === 'win32')", "test.runIf(process.platform !== 'win32')", "test.skipIf(SOCKETS_TOO_DEEP)", "test.skipIf(lan === undefined)",
      "const fixture = \"process.platform === 'linux'\"",
    ];
    [...inside, ...outside].forEach((source, i) => write(tree, `src/checkout-${i}.test.ts`, source));
    const expected = inside.map((_, i) => `src/checkout-${i}.test.ts`);
    symlinkSync("absent", join(tree, "src/link-out.test.ts"));
    expect(laneFiles(tree, "macos-pr")).toEqual([...expected, "src/link-out.test.ts"].sort());
    expect(laneFiles(tree, "macos-pr", ["src/gone.test.ts"])).toEqual(["src/gone.test.ts"]);
  });

  test("macos-pr covers every native probe and every removal still runs in both complete inventories", () => {
    const all = inventory(REPO);
    const kept = new Set(laneFiles(REPO, "macos-pr"));
    for (const suite of ["shared-deps-cow", "stop-proof", "isolated-env", "folder-look", "shutdown-proof", "pipes-after-exit",
      "ci-candidate", "deploy-stop", "agent-thread/session", "agent-thread/session.slow", "agent-thread/providers",
      "agent-thread/coding-compat.slow", "protected-storage-spawn", "subscription-chat", "shell-path", "test-home-guard",
      "evidence", "grant", "evals.slow", "release-check-report.slow", "e2e-scripts.slow", "orphan-sweep", "run-closeout", "run-host", "server/console-folder-hang",
      "checkout-idle.slow", "release-check.slow", "up-authority.slow"]) {
      expect(kept, suite).toContain(`src/${suite}.test.ts`);
    }
    for (const file of LANES["macos-pr"].smoke) expect(kept.has(file), file).toBe(true);
    for (const probe of Object.values(NATIVE_PROBES)) {
      const native = new RegExp(probe.source);
      expect(all.filter(file => native.test(readFileSync(join(REPO, file), "utf8")) && !kept.has(file))).toEqual([]);
    }
    const removed = laneFiles(REPO, "macos").filter(file => !kept.has(file));
    expect(removed.length).toBeGreaterThan(0);
    // Linux leaves the lane unset and nightly sets all. Check Vitest's actual include expression for both.
    const config = readFileSync(join(REPO, "vitest.config.ts"), "utf8");
    expect(config).toContain('include: lane === undefined || lane === "" || lane === "all" ? ' + JSON.stringify(INCLUDE).replace('","', '", "'));
    for (const file of removed) expect(all, file).toContain(file);
    const missing = new Map([[1, report([file(removed[0]!, 1, 1)])]]);
    expect(linuxSkipsProblem(missing, kept, { shards: 1, root })).toMatch(/ran in no macOS shard/);
    expect(linuxSkipsProblem(new Map(), kept, { shards: 1, root })).toMatch(/no readable report/);
  });

  test.each([
    ["needs(ctx, osFence())", "useFence(t)"],
    ["needs(ctx, seatbelt())", "useSeatbelt(t)"],
    ["needs(ctx, osFence())", "needs(t, osFence())"],
    ["liveUse(store)", "useComputer(store)"],
    ["process.platform === 'darwin'", "isMac()"],
    ["process.platform === 'darwin'", "switch (process.platform) { case 'darwin': break }"],
    ["process.platform === 'darwin'", "const os = process.platform; if (os === 'darwin') {}"],
    ["process.platform === 'darwin'", "const re = /[`]/; process.platform === 'darwin'; const end = /[`]/"],
    ["process.platform === 'darwin'", 'const re = /["]/; process.platform === "darwin"; const end = /["]/'],
  ])("macos-pr still requires the file after %s becomes %s", (before, after) => {
    const tree = mkdtempSync(join(scratch, "union-")), trusted = join(tree, "base");
    const script = join(REPO, "scripts/ci-shards.mjs");
    write(trusted, "src/kept.test.ts", before);
    write(tree, "src/kept.test.ts", after);
    write(tree, "src/added.test.ts", "needs(ctx, seatbelt())");
    write(tree, "src/plain.test.ts", "ordinary()");
    const rows = ["added", "kept"].map(id => ({ ...file(id), name: join(tree, `src/${id}.test.ts`) }));
    const verify = (files: FileResult[]) => {
      write(tree, "mac/shard-24-1/shard-report.json", JSON.stringify(report(files)));
      write(tree, "linux/shard-24-1/shard-report.json", JSON.stringify(report(rows)));
      return spawnSync(process.execPath, [script, "verify", join(tree, "mac"), "--root", tree, "--base", trusted,
        "--sha", "a".repeat(40), "--node", "24", "--shards", "1", "--lane", "macos-pr", "--linux-reports", join(tree, "linux"), "--linux-shards", "1"], { encoding: "utf8" });
    };
    const missing = verify(rows.slice(0, 1));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("ran in no shard (src/kept.test.ts)");
    const plan = spawnSync(process.execPath, [join(REPO, "scripts/ci-timings.mjs"), "plan-macos-pr", tree, trusted], { encoding: "utf8" });
    expect(plan.status, plan.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(tree, ".macos-pr.json"), "utf8"))).toEqual(["src/added.test.ts", "src/kept.test.ts"]);
    write(tree, ".macos-pr.json", "[]");
    const complete = verify(rows);
    if (after === "needs(t, osFence())") expect(complete.status, complete.stderr).toBe(0);
    else {
      expect(complete.status).toBe(1);
      expect(complete.stderr).toContain("src/kept.test.ts");
      expect(complete.stderr).toMatch(/macos-pr.*smoke/);
    }
    expect(verify(rows.slice(0, 1)).status).toBe(1);
  });

  test("macos-pr follows a Git rename, accepts a smoke entry and reports an unmatched deletion", () => {
    const trusted = mkdtempSync(join(scratch, "trusted-")), tree = join(scratch, "renamed");
    const old = "src/old.test.ts", moved = "src/new name.test.ts", deleted = "src/deleted.test.ts", other = "src/other.test.ts";
    const body = "test('still checks the same native behavior', () => { expect(result).toBe(true); });\n";
    write(trusted, old, "liveUse(store);\n" + body);
    write(trusted, deleted, "needs(ctx, osFence())");
    write(trusted, other, "needs(ctx, seatbelt())");
    gitIn(trusted, "init", "-q", "-b", "main");
    gitIn(trusted, "add", ".");
    gitIn(trusted, "commit", "-qm", "base");
    cpSync(trusted, tree, { recursive: true });
    const script = join(REPO, "scripts/ci-shards.mjs"), summary = join(tree, "summary");
    const verify = (...paths: string[]) => {
      writeFileSync(summary, "");
      const rows = [other, ...paths].map(path => ({ ...file(path), name: join(tree, path) }));
      write(tree, "reports/shard-24-1/shard-report.json", JSON.stringify(report(rows)));
      return spawnSync(process.execPath, [script, "verify", join(tree, "reports"), "--root", tree, "--base", trusted,
        "--sha", gitIn(tree, "rev-parse", "HEAD"), "--node", "24", "--shards", "1", "--lane", "macos-pr", "--linux-reports", join(tree, "reports"), "--linux-shards", "1"],
        { encoding: "utf8", env: { HOME: process.env["HOME"], PATH: process.env["PATH"], GITHUB_STEP_SUMMARY: summary } });
    };
    gitIn(tree, "rm", "-q", deleted);
    gitIn(tree, "mv", old, moved);
    write(tree, moved, "useComputer(store);\n" + body);
    gitIn(tree, "commit", "-qam", "move");
    expect(macPrFiles(tree, trusted)).toEqual([moved, other]);
    const policy = (entry: string) => write(tree, "scripts/ci-shards.mjs",
      readFileSync(script, "utf8").replace(/("macos-pr": \{\s*smoke: \[)/, `$1\n${entry}`));
    policy(`/*\n      "${moved}",\n*/`);
    const lost = verify(moved);
    expect(lost.status).toBe(1);
    expect(lost.stderr).toContain(moved);
    expect(lost.stderr).toMatch(/macos-pr.*smoke/);
    expect(readFileSync(summary, "utf8")).toContain(deleted);
    policy(`      "${moved}",`);
    const kept = verify(moved);
    expect(kept.status, kept.stderr).toBe(0);
    expect(readFileSync(summary, "utf8")).toContain(deleted);
    expect(readFileSync(summary, "utf8")).not.toContain(old);
    const helper = "src/helper.ts";
    gitIn(tree, "mv", moved, helper);
    gitIn(tree, "commit", "-qm", "rename outside the test inventory");
    const outside = verify();
    expect(outside.status).toBe(1);
    expect(outside.stderr).toContain(helper);
  });

  test("the join judges the lane: the shards must run exactly its files, once", () => {
    const tree = join(scratch, "lane-join");
    for (const one of ["src/mac.test.ts", "src/plain.test.ts"]) write(tree, one, one.includes("mac") ? "test('m', () => { if (process.platform === 'darwin') {} });\n" : "test('p', () => {});\n");
    const files = laneFiles(tree, "macos");
    expect(files).toEqual(["src/mac.test.ts"]);
    const at = (name: string) => ({ name: join(tree, name), status: "passed", assertionResults: [{ status: "passed" }] });
    const one = (names: string[]) => new Map<number, unknown>([[1, report(names.map(at))]]);
    expect(shardsProblem(one(["src/mac.test.ts"]), files, { shards: 1, root: tree, base: tree })).toBeNull();
    expect(shardsProblem(one([]), files, { shards: 1, root: tree, base: tree })).toMatch(/executed no tests|ran in no shard/);
    expect(shardsProblem(one(["src/mac.test.ts", "src/plain.test.ts"]), files, { shards: 1, root: tree, base: tree })).toMatch(/include policy doesn't find/);
    // The command line refuses a lane it doesn't know.
    const cli = spawnSync(process.execPath, [join(REPO, "scripts/ci-shards.mjs"), "verify", scratch, "--root", tree, "--base", tree, "--sha", "a".repeat(40), "--node", "24", "--shards", "1", "--lane", "windows"], { encoding: "utf8" });
    expect(cli.status).toBe(1);
    expect(cli.stderr).toMatch(/--lane takes all or macos/);
  });
});

describe("ci-speed item 1: timing-balanced shards", () => {
  const timings = { linux: { "a.test.ts": 100, "b.test.ts": 60, "c.test.ts": 50, "d.test.ts": 40, "e.test.ts": 10 }, darwin: { "a.test.ts": 300 } };
  test("every file goes to exactly one shard, longest first, and the same inputs give the same plan", () => {
    const files = ["e.test.ts", "d.test.ts", "c.test.ts", "b.test.ts", "a.test.ts", "new.test.ts"];
    const { plan } = planShards(files, timings, 2, { workers: 1 });
    expect([...plan.keys()].sort()).toEqual([...files].sort());
    expect(new Set(plan.values())).toEqual(new Set([0, 1]));
    // Balanced on time: a (100) alone against b+c (110), then d, e and the untimed file fill the lighter shard.
    expect(plan.get("a.test.ts")).not.toBe(plan.get("b.test.ts"));
    expect(planShards([...files].reverse(), timings, 2, { workers: 1 }).plan).toEqual(plan);
    expect(() => planShards(files, timings, 0)).toThrow(/no shard count/);
  });

  test("a file timed on one platform only weighs the same on the other; one never timed weighs a typical file", () => {
    const linux = planShards(["a.test.ts", "b.test.ts"], timings, 2, { platform: "linux" }).shards;
    const darwin = planShards(["a.test.ts", "b.test.ts"], timings, 2, { platform: "darwin" }).shards;
    expect(Math.max(...linux.map(one => one.longest))).toBe(100 + FILE_OVERHEAD_SECONDS);
    expect(Math.max(...darwin.map(one => one.longest))).toBe(300 + FILE_OVERHEAD_SECONDS);
    expect(planShards(["z.test.ts"], timings, 1).shards[0]!.total).toBeGreaterThan(0);
  });

  test("every file costs its shard its load as well as its own time, so small files don't pile onto one shard", () => {
    // Vitest's transform, setup and import of a file aren't in the reports' per-file times (ci.yml run 43154559868:
    // Linux shard 2 got 232 files to the others' ~94 and ran longest). Here 60 files of 0.1 s against one of 30 s: by
    // their own times alone the 60 all go beside the slow file's shard; with their load they split evenly.
    const small = Array.from({ length: 60 }, (_, at) => `s${String(at).padStart(2, "0")}.test.ts`);
    const light = { linux: { "slow.test.ts": 30, ...Object.fromEntries(small.map(file => [file, 0.1])) }, darwin: {} };
    const { plan, shards } = planShards(["slow.test.ts", ...small], light, 2, { workers: 1 });
    const counts = [0, 1].map(at => [...plan.values()].filter(shard => shard === at).length);
    expect(Math.abs(counts[0]! - counts[1]!)).toBeLessThanOrEqual(Math.ceil(30 / FILE_OVERHEAD_SECONDS));
    expect(Math.min(...counts)).toBeGreaterThan(10);
    expect(shards.reduce((sum, one) => sum + one.total, 0)).toBeCloseTo(30 + 60 * 0.1 + 61 * FILE_OVERHEAD_SECONDS, 6);
  });

  test("a shard with one very slow file still fills its other workers instead of starving while siblings overload", () => {
    // Regression from PR #590 (run 48580723511): with finish=max(longest, total/workers), a 125s file pinned its shard
    // at 125s and pushed 3.5x more work onto sibling shards (attack shard 1/3 ran 67s while shard 3/3 ran 387s).
    const others = Array.from({ length: 18 }, (_, at) => `f${String(at).padStart(2, "0")}.test.ts`);
    const table = { linux: { "giant.test.ts": 130, ...Object.fromEntries(others.map(file => [file, 20])) }, darwin: {} };
    const { plan, shards } = planShards(["giant.test.ts", ...others], table, 3, { platform: "linux", workers: 3 });
    const giantShard = plan.get("giant.test.ts")!;
    const giantCount = [...plan.values()].filter(shard => shard === giantShard).length;
    expect(giantCount).toBeGreaterThan(3);
    const estimates = shards.map(one => one.estimate);
    expect(Math.max(...estimates) - Math.min(...estimates)).toBeLessThanOrEqual(80);
    const nonGiant = shards.filter((_, idx) => idx !== giantShard).map(one => one.estimate);
    expect(Math.max(...nonGiant)).toBeLessThan(90);
  });

  test("a refresh over several runs takes each file's median, so one fast or slow runner doesn't set the plan", () => {
    expect(medianTimes([{ "a.test.ts": 10, "b.test.ts": 1 }, { "a.test.ts": 30, "c.test.ts": 4 }, { "a.test.ts": 12, "b.test.ts": 2 }]))
      .toEqual({ "a.test.ts": 12, "b.test.ts": 1.5, "c.test.ts": 4 });
    expect(medianTimes([])).toEqual({});
  });

  test("a refresh reports only the newest Node 22 timings without changing the checkout", () => {
    const tree = join(scratch, "refresh");
    for (const script of ["ci-timings", "ci-shards", "ci-scope", "deploy-git"]) {
      cpSync(join(REPO, "scripts", script + ".mjs"), join(tree, "scripts", script + ".mjs"));
    }
    write(tree, "test/timings.json", "{}");
    write(tree, "src/a.test.ts", "");
    for (const [shard, endTime] of [["shard-22-1-a1", 1000], ["shard-22-1-a2", 2000], ["macos-shard-22-1-a1", 3000], ["shard-24-1-a1", 4000]]) {
      write(tree, `reports/${shard}/shard-report.json`, JSON.stringify({
        testResults: [{ name: join(tree, "src/a.test.ts"), startTime: 0, endTime }],
      }));
    }
    const refresh = () => spawnSync(process.execPath, ["scripts/ci-timings.mjs", "refresh", "--from", "reports"], { cwd: tree, encoding: "utf8" });
    const result = refresh();
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(tree, "test/timings.json"), "utf8")).toBe("{}");
    expect(JSON.parse(result.stdout)).toMatchObject({ linux: { "src/a.test.ts": 2 }, darwin: { "src/a.test.ts": 3 } });
    // The coverage requirement belongs to a fresh snapshot, never to a release checkout.
    write(tree, "src/b.test.ts", "");
    expect(refresh().status).toBe(1);
  });

  test("old and missing timings still assign this checkout's entire suite exactly once", () => {
    const all = inventory(REPO);
    write(scratch, "old.json", JSON.stringify({ linux: { "src/gone.test.ts": 9, [all[0]!]: 5 } }));
    const checked = join(scratch, "checked.json");
    write(scratch, "checked.json", JSON.stringify({ linux: { [all[0]!]: 3, [all[1]!]: 7 }, darwin: { [all[0]!]: 12 } }));
    const combined = readTimings(join(scratch, "old.json"), checked);
    expect(combined.linux[all[0]!]).toBe(4);
    expect(combined.linux[all[1]!]).toBe(7);
    expect(combined.darwin[all[0]!]).toBe(12);
    expect(readTimings(join(scratch, "missing.json"), checked)).toEqual(readTimings(checked));
    for (const name of ["old.json", "missing.json"]) {
      const table = readTimings(join(scratch, name));
      for (const [platform, count] of [["linux", 12], ["darwin", 5]] as const) {
        const { plan } = planShards(all, table, count, { platform });
        expect(new Set(plan.keys())).toEqual(new Set(all));
        expect(new Set(plan.values())).toEqual(new Set(Array.from({ length: count }, (_, i) => i)));
        expect(planShards([...all].reverse(), table, count, { platform }).plan).toEqual(plan);
      }
    }
  });
});

describe("CI cost budget is read from the trusted base", () => {
  const baseFiles = ["src/a.test.ts", "src/b.test.ts"];
  const files = [...baseFiles, "src/new.slow.test.ts"];
  const timings = { linux: { [baseFiles[0]!]: 10, [baseFiles[1]!]: 10 }, darwin: {} };
  const policy = { version: 1, mode: "observe", growthPercent: 5, lanes: {
    "linux:all": { maxProjectedShardSeconds: 50, maxProjectedWorkerSeconds: 30, maxMeasuredFileSeconds: 50 },
  } };
  const data = (list: string[], actual: number[]) => new Map([[1, { success: true, testResults: list.map((name, at) => ({
    name: join(root, name), startTime: 1_000, endTime: 1_000 + actual[at]! * 1000,
  })) }]]);
  const assess = (list: string[], actual: number[], mode = "observe") => assessBudget({
    baseFiles, files: list, timings, platform: "linux", lane: "all", shards: 1, policy: { ...policy, mode },
    measured: measuredFiles(data(list, actual), list, root),
  });

  test("reports added cost in observe mode and refuses it after calibrated enforcement; no files are selected away", () => {
    const observed = assess(files, [10, 10, 20]);
    expect(observed).toMatchObject({ blocked: false, verdict: "over budget (observed)", added: [files[2]], untimed: [files[2]], measuredSeconds: 40 });
    expect(observed.candidate.files).toBe(3);
    expect(observed.growth).toBeGreaterThan(5);
    expect(assess(files, [10, 10, 20], "enforce").blocked).toBe(true);
    expect(renderBudget(observed, "linux", "all")).toContain("src/new.slow.test.ts");
  });

  test("an existing file's measured regression shows even when the inventory and projection did not grow", () => {
    const result = assess(baseFiles, [60, 10], "enforce");
    expect(result.growth).toBe(0);
    expect(result.blocked).toBe(true);
    expect(result.regressions).toEqual([{ file: baseFiles[0], actual: 60, baseline: 10, delta: 50 }]);
    expect(assess(baseFiles, [10, 10], "enforce").blocked).toBe(false);
  });

  test("duplicate, absent, out-of-checkout or invalid times never count as a fast complete sample", () => {
    const incomplete = measuredFiles(data([baseFiles[0]!, baseFiles[0]!, "../outside.test.ts"], [10, 10, 1]), baseFiles, root);
    expect(incomplete.complete).toBe(false);
    expect(incomplete.missing).toEqual(baseFiles);
    const invalid = measuredFiles(data(baseFiles, [10, -1]), baseFiles, root);
    const result = assessBudget({ baseFiles, files: baseFiles, timings, platform: "linux", lane: "all", shards: 1,
      policy: { ...policy, mode: "enforce" }, measured: invalid });
    expect(result).toMatchObject({ measuredSeconds: null, blocked: true });
    expect(result.violations).toContain("measured file times are incomplete");
    const noBaseline = assessBudget({ baseFiles, files: baseFiles, timings: { linux: {}, darwin: {} }, platform: "linux", lane: "all", shards: 1,
      policy: { ...policy, mode: "enforce" }, measured: measuredFiles(data(baseFiles, [10, 10]), baseFiles, root) });
    expect(noBaseline).toMatchObject({ timedBasePercent: 0, blocked: true });
    expect(noBaseline.violations.join(" ")).toContain("trusted timing model");
  });

  test("reads the policy from the named base and refuses a malformed ceiling", () => {
    const trusted = join(scratch, "budget-trusted"), candidate = join(scratch, "budget-candidate");
    write(trusted, "scripts/ci-budgets.json", JSON.stringify(policy));
    write(candidate, "scripts/ci-budgets.json", JSON.stringify({ ...policy, growthPercent: 100 }));
    expect(readBudget(trusted).growthPercent).toBe(5);
    write(trusted, "scripts/ci-budgets.json", JSON.stringify({ ...policy, lanes: { "linux:all": {} } }));
    expect(() => readBudget(trusted)).toThrow(/invalid trusted budget/);
  });
});

describe("Codex review round 1, P1: what Linux skips, the macOS lane runs", () => {
  test("a capability probe, a conditional skip or needs() puts a file in the lane, whatever its name", () => {
    const tree = join(scratch, "lane-probes");
    write(tree, "src/a.test.ts", "describe.skipIf(!macosFenceAvailable())('fenced', () => {});\n");
    write(tree, "src/b.test.ts", "const FENCED = macosFenceAvailable() || linuxFenceAvailable();\nif (FENCED) test('x', () => {});\n");
    write(tree, "src/c.test.ts", "test.runIf(HAS_DOCKER)('mail', () => {});\n");
    write(tree, "src/d.test.ts", "test('n', ctx => { needs(ctx, codexSandbox()); });\n");
    write(tree, "src/e.test.ts", "if (os.platform() === 'darwin') {}\n");
    // A skip spelled inside a fixture's text, unconditional, isn't a reason: such a file stays on Linux.
    write(tree, "src/f.test.ts", "const fixture = \"test.skip('later', () => {});\";\ntest('f', () => {});\n");
    expect(laneFiles(tree, "macos")).toEqual(["src/a.test.ts", "src/b.test.ts", "src/c.test.ts", "src/d.test.ts", "src/e.test.ts"]);
  });

  test("in this checkout: the fenced suites Codex found outside the lane are in it", () => {
    const lane = laneFiles(REPO, "macos");
    for (const file of ["src/console-instance.slow.test.ts", "src/acp-check.slow.test.ts", "src/eval-oracle.test.ts", "src/flow-code.test.ts"]) expect(lane, file).toContain(file);
    // Every file whose text can skip or narrow by a capability is in, so the join's report check below never has to catch one.
    const all = inventory(REPO);
    const probed = all.filter(file => LANES.macos.probes.test(readFileSync(join(REPO, file), "utf8")));
    expect(probed.filter(file => !lane.includes(file))).toEqual([]);
  });

  test("the macOS join fails when a file Linux skipped part of ran in no macOS shard, and when a Linux report is missing", () => {
    const tree = join(scratch, "linux-skips");
    const at = (name: string, statuses: string[]) => ({ name: join(tree, name), status: statuses.includes("passed") ? "passed" : "skipped", assertionResults: statuses.map(status => ({ status })) });
    const linux = new Map<number, unknown>([
      [1, report([at("src/fenced.test.ts", ["skipped", "skipped"]), at("src/plain.test.ts", ["passed"])])],
      [2, report([at("src/partly.test.ts", ["passed", "skipped"])])],
    ]);
    expect(linuxSkipsProblem(linux, new Set(["src/fenced.test.ts", "src/partly.test.ts"]), { shards: 2, root: tree })).toBeNull();
    // Wholly skipped on Linux and not run on the Mac: Codex's console-instance case.
    expect(linuxSkipsProblem(linux, new Set(["src/partly.test.ts"]), { shards: 2, root: tree })).toMatch(/src\/fenced\.test\.ts.*must run them/);
    // Partly skipped counts the same.
    expect(linuxSkipsProblem(linux, new Set(["src/fenced.test.ts"]), { shards: 2, root: tree })).toMatch(/src\/partly\.test\.ts/);
    // Fail closed: a Linux shard without a readable report.
    expect(linuxSkipsProblem(new Map([[1, linux.get(1)]]), new Set(["src/fenced.test.ts", "src/partly.test.ts"]), { shards: 2, root: tree })).toMatch(/Linux shard 2\/2 gave no readable report/);
    expect(linuxSkipsProblem(new Map([[1, null], [2, linux.get(2)]]), new Set(), { shards: 2, root: tree })).toMatch(/Linux shard 1\/2/);
    expect(linuxSkipsProblem(linux, new Set(), { shards: 0, root: tree })).toMatch(/no Linux shard count/);
  });

  test.each(["macos", "macos-pr"])("the command line refuses %s without Linux reports or with a missed skip", lane => {
    const tree = join(scratch, "linux-skips-cli");
    write(tree, "src/mac.test.ts", "test('m', () => { if (process.platform === 'darwin') {} });\n");
    write(tree, "src/plain.test.ts", "test('p', () => {});\n");
    const mac = join(scratch, "mac-reports"), lin = join(scratch, "linux-reports");
    write(mac, "shard-24-1/shard-report.json", JSON.stringify(report([{ name: join(tree, "src/mac.test.ts"), status: "passed", assertionResults: [{ status: "passed" }] }])));
    const cli = (extra: string[]) => spawnSync(process.execPath, [join(REPO, "scripts/ci-shards.mjs"), "verify", mac, "--root", tree, "--base", tree, "--sha", "a".repeat(40), "--node", "24", "--shards", "1", "--lane", lane, ...extra], { encoding: "utf8" });
    expect(cli([]).stderr).toMatch(/a lane needs --linux-reports/);
    // Linux skipped part of plain.test.ts, which the lane doesn't hold: the join fails.
    write(lin, "shard-24-1/shard-report.json", JSON.stringify(report([{ name: join(tree, "src/plain.test.ts"), status: "passed", assertionResults: [{ status: "passed" }, { status: "skipped" }] }])));
    const failed = cli(["--linux-reports", lin, "--linux-shards", "1"]);
    expect(failed.status).toBe(1);
    expect(failed.stderr).toMatch(/src\/plain\.test\.ts.*must run them/);
    write(lin, "shard-24-1/shard-report.json", JSON.stringify(report([{ name: join(tree, "src/plain.test.ts"), status: "passed", assertionResults: [{ status: "passed" }] }])));
    const passed = cli(["--linux-reports", lin, "--linux-shards", "1"]);
    expect(passed.status, passed.stderr).toBe(0);
  });
});
