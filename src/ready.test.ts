import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { checkOut, drain, failuresOf, hookPart, openAll, Machine, machinesOf, phoneJourneys, repeatOf, runnersNote, startsFor, verdicts } from "../scripts/ready.mjs";
import { commitNote, namesProblems, ownWords } from "../scripts/ready-commit.mjs";
import { mappingProblems, pullRequestJobs, REQUIRED, requiredChecks } from "../scripts/ready-checks.mjs";
import { stopGroups } from "../scripts/ready-worker.mjs";
import { proofNote, treeOf, writeProof } from "../scripts/ready-proof.mjs";
import { gitIn, repoWith } from "../test/release-check-fixture.js";
import { REQUIRED_PR_CHECKS } from "./release.js";

const ROOT = join(import.meta.dirname, "..");
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "ready-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("every check CI requires is accounted for", () => {
  test("nothing in the workflows is unknown, and every check a release waits for is on the list", () => {
    const jobs = pullRequestJobs(ROOT);
    expect(mappingProblems(jobs)).toEqual([]);
    expect(Object.keys(REQUIRED)).toEqual(expect.arrayContaining([...REQUIRED_PR_CHECKS]));
    // Each one either has parts that run, or says why none does.
    for (const { check, parts, none, nightly } of requiredChecks(jobs)) expect(parts.length > 0 || none !== undefined || nightly, check).toBe(true);
  });

  test.each([
    ["a new job", "guard-checks.yml", (text: string) => text + "\n  spelling:\n    name: spelling\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npx spell\n", /spelling.*is a new check/],
    ["a new workflow", "spelling.yml", () => "name: Spelling\non: pull_request\njobs:\n  spelling:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: npx spell\n", /spelling\.yml#spelling.*is a new check/],
    ["a new step in a required job", "guard-checks.yml", (text: string) => text + "\n      - name: Spelling\n        run: npx spell\n", /new step, "Spelling"/],
    ["a renamed check", "guard-checks.yml", (text: string) => text.replace("name: guard checks", "name: guards"), /No workflow has a job named "guard checks"/],
  ])("%s is reported", (_what, file, change, message) => {
    cpSync(join(ROOT, ".github"), join(dir, ".github"), { recursive: true });
    const path = join(dir, ".github/workflows", file);
    writeFileSync(path, change(existsSync(path) ? readFileSync(path, "utf8") : ""));
    expect(mappingProblems(pullRequestJobs(dir)).join("\n")).toMatch(message);
  });
});

describe("one run on a machine at a time", () => {
  const machine = () => new Machine({ name: "one", folder: dir, workers: 2, sideBySide: 2, path: [], env: {} });
  const forever = { name: "forever", cwd: ".", argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"] };
  const owner = () => JSON.parse(readFileSync(join(dir, "ready/owner.json"), "utf8")) as { pid: number; groups: { pid: number }[] };
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

  test("a second run is refused and told who has it, and the lock goes with its owner", async () => {
    const first = machine(), second = machine();
    expect(await first.open({ run: "1", label: "branch one" })).toHaveProperty("ready");
    expect(await second.open({ run: "2", label: "branch two" })).toMatchObject({ busy: { label: "branch one", left: false } });
    const part = first.run(forever);
    await vi.waitFor(() => expect(owner().groups).toHaveLength(1));
    const [group] = owner().groups;
    await first.close();
    // Closing stops what the run had started.
    expect(await part).toMatchObject({ code: null, signal: "SIGTERM" });
    expect(alive(group!.pid)).toBe(false);
    expect(await second.open({ run: "2", label: "branch two" })).toHaveProperty("ready");
    await second.close();
  });

  test("when an owner is killed, its leftover programs keep others out until they end", async () => {
    const first = machine(), second = machine();
    await first.open({ run: "1", label: "branch one" });
    void first.run(forever);
    await vi.waitFor(() => expect(owner().groups).toHaveLength(1));
    const { pid, groups: [group] } = owner();
    process.kill(pid, "SIGKILL");
    await first.closed;
    expect(await second.open({ run: "2", label: "branch two" })).toMatchObject({ busy: { label: "branch one", left: true, groups: [{ pid: group!.pid }] } });
    process.kill(group!.pid, "SIGKILL");
    await vi.waitFor(() => expect(alive(group!.pid)).toBe(false));
    expect(await second.open({ run: "2", label: "branch two" })).toHaveProperty("ready");
    await second.close();
  });

  test("a wrapper exiting first cannot leave its child behind when the machine closes", async () => {
    const one = machine();
    await one.open({ run: "1", label: "wrapper" });
    let pid = 0;
    try {
      const wrapper = 'const child = require("child_process").spawn(process.execPath, ["-e", "process.stdin.resume(); setInterval(()=>{},1000)"], { stdio: "ignore" }); require("fs").writeFileSync("pid", String(child.pid)); child.unref()';
      expect(await one.run({ name: "wrapper", cwd: ".", argv: [process.execPath, "-e", wrapper] })).toMatchObject({ code: 0 });
      pid = Number(readFileSync(join(dir, "ready/pid")));
      if (alive(pid)) expect(owner().groups).toHaveLength(1);
      await one.close();
      expect(alive(pid)).toBe(false);
    } finally {
      await one.close();
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  });

  test("a process group whose leader no longer matches is never signalled", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { detached: true, stdio: "pipe" });
    try {
      await stopGroups([{ pid: child.pid!, started: "a different start time" }]);
      expect(alive(child.pid!)).toBe(true);
    } finally { child.stdin.end(); }
  });

  test("an unusable machine is closed even while waiting for a free one", async () => {
    let closed = 0;
    const wrong = { name: "wrong", open: async () => ({ ready: { node: "v22.0.0" } }), close: async () => { closed++; } };
    expect(await openAll([wrong], {}, true)).toEqual([]);
    expect(closed).toBe(1);
  });

  test("cancelling the hook ends its own process group", async () => {
    const base = repoWith(dir, { a: "a" }, { a: "b" });
    mkdirSync(join(dir, ".git/hooks/toolroll-pre-push"));
    writeFileSync(join(dir, ".git/hooks/pre-push"), "#!/bin/bash\ncat >/dev/null\necho $$ > pid\nexec node -e 'setInterval(()=>{},1000)'\n", { mode: 0o755 });
    const stop = new AbortController(), result = hookPart(dir, { sha: base, branch: "main", signal: stop.signal });
    await vi.waitFor(() => expect(existsSync(join(dir, "pid"))).toBe(true));
    const pid = Number(readFileSync(join(dir, "pid")));
    try {
      stop.abort();
      await vi.waitFor(() => expect(alive(pid)).toBe(false));
      expect(await result).toMatchObject({ code: 1 });
    } finally { if (alive(pid)) process.kill(pid, "SIGKILL"); await result; }
  });

  test("a report with a skip or todo must satisfy the same base and git rules as the CI jobs", async () => {
    const one = machine(), base = join(dir, "ready/base"), file = "src/a.test.ts";
    await one.open({ run: "1", label: "reports" });
    try {
      mkdirSync(join(dir, "ready/copy"));
      mkdirSync(join(base, "src"), { recursive: true });
      mkdirSync(join(base, "scripts"));
      for (const name of ["ci-shards", "ci-scope", "deploy-git", "ci-no-skips"]) cpSync(join(ROOT, "scripts", name + ".mjs"), join(base, "scripts", name + ".mjs"));
      writeFileSync(join(base, "package.json"), JSON.stringify({ scripts: { "test:git": "vitest run test/attacks/checkout-git-" } }));
      const check = async (status: string, path = file, title = "other") => {
        const report = { success: true, numPassedTests: 1, numFailedTests: 0, numFailedTestSuites: 0, numTotalTests: 2,
          numPendingTests: status === "todo" ? 0 : 1, numTodoTests: status === "todo" ? 1 : 0,
          testResults: [{ name: join(realpathSync(dir), "ready/copy", path), status: "passed", assertionResults: [{ status: "passed" }, { status, title, fullName: title }] }] };
        const part = { name: "tests", id: "suite", files: [path], report: "{out}.json", argv: [process.execPath, "-e", 'require("fs").writeFileSync("{out}.json", ' + JSON.stringify(JSON.stringify(report)) + ')'] };
        return failuresOf([{ part, ...await one.run(part) }]);
      };
      writeFileSync(join(base, file), "test('always')");
      for (const status of ["skipped", "todo"]) expect.soft(await check(status)).toHaveLength(1);
      writeFileSync(join(base, file), "test.runIf(available)");
      expect(await check("skipped")).toEqual([]);
      const attack = "test/attacks/checkout-git-a.test.ts";
      expect.soft(await check("skipped", attack)).toHaveLength(1);
      expect(await check("skipped", attack, "native fixture")).toEqual([]);
    } finally { await one.close(); }
  });

  test("the distributed page checks use main's judge even when the build replaces its local copy", async () => {
    const root = join(dir, "source"), machineOne = machine();
    mkdirSync(root);
    const judge = "scripts/speed-budget.mjs";
    const base = repoWith(root, {
      "package.json": '{"name":"x","version":"1.0.0"}',
      "package-lock.json": JSON.stringify({ name: "x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0" } } }),
      [judge]: 'import {readFileSync} from "node:fs"; if (readFileSync("dist/size", "utf8") === "heavy") { console.error("over budget"); process.exitCode = 1; }',
      "src/page.ts": "small", "design/token": "one", "test/perf/speed-ceilings.json": "{}",
    }, { "src/page.ts": "heavy" });
    writeFileSync(join(root, ".git/hooks/toolroll-build-copies"), machineOne.repository() + "\n");
    try {
      await machineOne.open({ run: "1", label: "pages" });
      await checkOut(root, machineOne, { sha: gitIn(root, "rev-parse", "HEAD"), base });
      expect(await machineOne.run({ name: "build", argv: ["bash", "-c", `mkdir dist && cp src/page.ts dist/size && echo 'process.exit(0)' > ${judge}`] })).toMatchObject({ code: 0 });
      expect(await machineOne.run({ id: "pages", name: "pages", argv: ["node", judge] })).toMatchObject({ code: 1, tail: expect.stringContaining("over budget") });
    } finally { await machineOne.close(); }
  });

  test("a commit is copied, its commands run there, and the shell's secrets stay behind", async () => {
    const lock = { name: "x", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "x", version: "1.0.0" } } };
    const root = join(dir, "source");
    mkdirSync(root);
    const base = repoWith(root, { "package.json": '{"name":"x","version":"1.0.0"}', "package-lock.json": JSON.stringify(lock), "scripts/a.mjs": "old" }, { "scripts/a.mjs": "new" });
    const one = machine();
    vi.stubEnv("GITHUB_TOKEN", "not-for-tests");
    try {
      await one.open({ run: "1", label: "x" });
      const told = { sha: gitIn(root, "rev-parse", "HEAD"), base };
      const copies = join(root, ".git/hooks/toolroll-build-copies");
      mkdirSync(join(root, ".git/hooks/toolroll-pre-push"));
      await expect(checkOut(root, one, told)).rejects.toThrow(copies);
      await expect(checkOut(root, one, told)).rejects.toThrow("\n" + one.repository());
      expect(existsSync(copies)).toBe(false);
      expect(existsSync(join(dir, "ready/repo.git"))).toBe(false);
      writeFileSync(copies, one.repository() + "\n");
      await checkOut(root, one, told);
      // An engine an earlier run built in the copy, which GitHub's copies never have.
      const target = join(dir, "ready/copy/tui/target/ci");
      mkdirSync(target, { recursive: true });
      writeFileSync(join(target, "toolroll-engine"), "");
      await checkOut(root, one, told);
      expect(existsSync(target)).toBe(false);
      const script = "echo $(cat scripts/a.mjs) $(cat ../base/scripts/a.mjs) token=$GITHUB_TOKEN set=$A; echo '  - ❌ Send a reply'; echo '    - Timed out'; exit 3";
      expect(await one.run({ name: "look", argv: ["bash", "-c", script], env: { A: "{dir}" } })).toMatchObject({
        code: 3, tail: expect.stringContaining(`new old token= set=${join(dir, "ready")}`),
        report: { failed: [{ file: "", test: "Send a reply", why: "Timed out" }] },
      });
      // Xcode says a failed iPhone journey this way, once for each reason. The first is the one to read.
      const phone = "for why in 'failed - gone' 'failed - later'; do echo \"shard 0: /x/A.swift:7: error: -[Tests.Journey testRow] : $why\"; done; exit 1";
      expect(await one.run({ name: "phone", argv: ["bash", "-c", phone] })).toMatchObject({ report: { failed: [{ file: "", test: "testRow", why: "failed - gone" }] } });
    } finally { vi.unstubAllEnvs(); await one.close(); }
  });
});

test("a change to the Mac's computer use bridge also runs that workflow's own checks", () => {
  const jobs = pullRequestJobs(ROOT), starts = (...changed: string[]) => startsFor(jobs, "mac-bridge.yml", changed);
  expect(starts("README.md", "mac/Sources/ToolrollApp/ComputerUseBridge.swift")).toBe(true);
  expect(starts("src/computer-use/session.ts")).toBe(true);
  expect(starts("README.md", "mac/Sources/ToolrollApp/LeadWorkViews.swift")).toBe(false);
});

test("a change to a page, its server or the bundler also compares every page's size", () => {
  const jobs = pullRequestJobs(ROOT), starts = (...changed: string[]) => startsFor(jobs, "wire-budgets.yml", changed);
  for (const path of ["src/browser/workflow-picker.tsx", "src/server/a.ts", "scripts/browser-build.mjs"]) expect(starts("README.md", path)).toBe(true);
  expect(starts("README.md", "src/scout.ts")).toBe(false);
});

test("a screen's change brings the journeys that use it, a release brings all of them, and a file no journey sees is named", () => {
  const screen = (words: string) => `struct Inbox: View { var body: some View { Button("${words}") {} } }\n`, tests = "ios/ToolrollCompanionUITests/InboxJourney.swift";
  const base = repoWith(dir, {
    "ios/ToolrollCompanion/Inbox.swift": screen("Review all"), "ios/ToolrollCompanion/Quiet.swift": "struct Quiet { let n = 1 }\n",
    [tests]: 'final class InboxJourney: XCTestCase {\n    func testReview() { app.buttons["Review all"].tap() }\n    func testOther() { app.buttons["Cancel"].tap() }\n}\n',
  }, { "ios/ToolrollCompanion/Inbox.swift": screen("Decide all"), "ios/ToolrollCompanion/Quiet.swift": "struct Quiet { let n = 2 }\n" });
  expect(phoneJourneys(dir, base, "a-branch")).toEqual({ run: ["ToolrollCompanionUITests/InboxJourney/testReview"], silent: ["ios/ToolrollCompanion/Quiet.swift"] });
  expect(phoneJourneys(dir, base, "release-1.2.3").run).toEqual([]);
  expect(phoneJourneys(dir, "HEAD", "a-branch").run).toBeNull();
});

test("a shared control and a specific screen bring smoke and matching journeys together", () => {
  const file = "ios/ToolrollCompanion/Inbox.swift";
  const base = repoWith(dir, {
    [file]: 'struct Inbox: View { var body: some View { Button("Review all") {} ; Button("Shared control") {} } }',
    "ios/ToolrollCompanionUITests/InboxJourney.swift": ["final class InboxJourney: XCTestCase {",
      '    func testReview() { app.buttons["Review all"].tap() }',
      ...Array.from({ length: 13 }, (_, n) => `    func testShared${n}() { app.buttons["Shared control"].tap() }`), "}"].join("\n"),
  }, { [file]: "struct Inbox {}" });
  expect(phoneJourneys(dir, base, "feature").run).toEqual(["ToolrollCompanionUITests/InboxJourney/testReview", "--smoke"]);
});

test("the iPhone runner keeps both sets once and cleans up on termination", () => {
  const prefix = readFileSync(join(ROOT, "ios/scripts/run-ui-journeys.sh"), "utf8").split("# The seeded Macs")[0]!;
  const run = spawnSync("bash", ["-c", prefix + '\nxcrun() { echo "$3" >> deleted; }\nclones=(one)\necho "${plan[0]}"\nkill -TERM $$', "fixture", "sim",
    "ToolrollCompanionUITests/CompanionJourneyUITests/test07SteerAndStop", "Other/testMine", "--smoke", "--out", dir], { cwd: dir, encoding: "utf8" });
  expect.soft(run.stdout.match(/test07SteerAndStop/g)).toHaveLength(1);
  expect.soft(run.stdout).toContain("test10ResumeCardWithPasskey");
  expect.soft(run.stdout).toContain("Other/testMine");
  expect.soft(run.status).toBe(143);
  expect(readFileSync(join(dir, "deleted"), "utf8")).toBe("one\none\n");
});

test("a run warns when GitHub is using the same machines, and says nothing when it can't know", () => {
  const gh = (script: string) => { writeFileSync(join(dir, "gh"), `#!/bin/sh\n${script}\n`); chmodSync(join(dir, "gh"), 0o755); return runnersNote(ROOT); };
  vi.stubEnv("PATH", `${dir}:/usr/bin:/bin`);
  try {
    expect(gh("printf 'one\\ntwo\\n'")).toMatch(/^GitHub is running 2 jobs on your own runners \(one, two\)\./);
    expect(gh("true")).toBeNull();
    expect(gh("exit 1")).toBeNull();
  } finally { vi.unstubAllEnvs(); }
});

test("a machines file is checked, and an address that ssh would read as an option is refused", () => {
  const one = { name: "one", host: "me@host", folder: "~/builds", workers: 4 };
  expect(machinesOf({ machines: [one] })).toMatchObject([{ name: "one", sideBySide: 1, path: [], env: {} }]);
  for (const bad of [{ host: "-oProxyCommand=x" }, { host: "a b" }, { folder: "builds" }, { workers: 0 }, { name: "" }, { sideBySide: 0 }]) expect(() => machinesOf({ machines: [{ ...one, ...bad }] })).toThrow();
  expect(() => machinesOf({ machines: [one, one] })).toThrow("name of its own");
  expect(() => machinesOf({})).toThrow();
});

describe("the parts", () => {
  type Part = { id: string; name: string; vitest?: boolean; needs?: string[]; files?: string[] };
  /** A machine whose commands are answered here. */
  class Fake extends Machine {
    seen: string[] = [];
    most = 0;
    usable = true;
    constructor(name: string, private answer: (part: Part) => object, public can: string[] = []) { super({ name, folder: "/x", workers: 1, sideBySide: 3 }); }
    override run(part: Part) {
      this.seen.push(part.name);
      this.most = Math.max(this.most, [...this.running].filter(one => (one as Part).vitest).length);
      return Promise.resolve({ seconds: 1, ...this.answer(part) });
    }
  }
  const good = (part: Part) => ({ code: 0, tail: "", report: { files: part.files ?? [], failed: [] } });
  const quiet = () => { /* no output */ };

  test("a lost machine's part runs elsewhere, two test runs never share a copy, and nothing stops at a failure", async () => {
    const parts: Part[] = [1, 2, 3, 4].map(at => ({ id: "suite", name: `tests ${at}`, vitest: true, files: [`${at}.test.ts`] }));
    const lost = new Fake("a", () => ({ lost: true }));
    const kept = new Fake("b", part => part.name === "tests 2" ? { code: 1, tail: "", report: { files: part.files, failed: [{ file: "2.test.ts", test: "adds", why: "1 is not 2" }] } } : good(part));
    const results = await drain([lost, kept], parts, quiet);
    expect(lost.seen).toHaveLength(1);
    expect([...kept.seen].sort()).toEqual(["tests 1", "tests 2", "tests 3", "tests 4"]);
    expect(kept.most).toBe(1);
    expect(failuresOf(results)).toMatchObject([{ part: "tests 2", file: "2.test.ts", test: "adds", why: "1 is not 2", times: 1 }]);
  });

  test("a test file that never ran, a run nobody finished and a repeated failure each count once", async () => {
    const again = Array.from({ length: 10 }, (_, at) => ({ id: "repeat", of: 10, name: `repeat ${at}`, vitest: true, files: ["a.test.ts"] }));
    const failed = { file: "a.test.ts", test: "waits", why: "late" };
    const flaky = new Fake("a", part => part.id === "repeat" && ["repeat 3", "repeat 9"].includes(part.name) ? { code: 1, tail: "", report: { files: part.files, failed: [failed] } }
      : part.id === "suite" ? { code: 0, tail: "", report: { files: [], failed: [] } } : good(part));
    expect(failuresOf(await drain([flaky], [{ id: "suite", name: "tests 1", vitest: true, files: ["b.test.ts"] }, ...again], quiet))).toMatchObject([
      { part: "tests 1", why: expect.stringContaining("never ran: b.test.ts") }, { ...failed, part: "repeats", times: 2, of: 10 }]);
    expect(failuresOf(await drain([new Fake("a", () => ({ lost: true }))], [{ id: "suite", name: "tests 1" }], quiet))).toMatchObject([{ part: "tests 1", why: expect.stringContaining("never finished") }]);
  });

  test("tests repeat only when named, and a slip in that says so before anything runs", () => {
    const files = ["src/a.test.ts", "src/b.test.ts"];
    expect(repeatOf(["--wait"], files)).toBeNull();
    expect(repeatOf(["--repeat", "5", "src/b.test.ts", "src/b.test.ts", "--wait"], files)).toEqual({ times: 5, files: ["src/b.test.ts"] });
    for (const args of [["--repeat"], ["--repeat", "src/a.test.ts"], ["--repeat", "0", "src/a.test.ts"], ["--repeat", "5", "--wait"]]) expect(() => repeatOf(args, files)).toThrow(/how often/);
    expect(() => repeatOf(["--repeat", "5", "src/gone.test.ts"], files)).toThrow("src/gone.test.ts");
  });

  test("a check passes only when all its parts did, and one no machine could run is said to be open", async () => {
    const checks = [
      { check: "suite", parts: ["build", "suite"], gap: "Not on Linux." }, { check: "app", parts: ["journeys"] }, { check: "both", parts: ["suite", "swift"] },
      { check: "windows", parts: [], none: "It needs Windows." }, { check: "types", parts: ["types"] }, { check: "forgotten", parts: ["else"] }, { check: "old", parts: [], nightly: true },
    ];
    const parts = [{ id: "suite", name: "tests" }, { id: "journeys", name: "journeys", needs: ["docker"] }, { id: "types", name: "types" }];
    const results = await drain([new Fake("a", part => part.id === "types" ? { code: 2, tail: "wrong type" } : good(part))], parts, quiet);
    expect(verdicts(checks, results, { swift: "No Swift change." })).toEqual([
      { check: "suite", state: "passed", why: "Not on Linux." }, { check: "app", state: "not covered", why: "No machine here has docker." }, { check: "both", state: "passed" },
      { check: "windows", state: "not covered", why: "It needs Windows." }, { check: "types", state: "failed" }, { check: "forgotten", state: "not covered", why: "Nothing ran for else." },
      { check: "old", state: "not needed", why: expect.any(String) },
    ]);
  });
});

test("the proof counts only for the exact code and the main it was compared with", () => {
  const base = repoWith(dir, { "a.txt": "1" }, { "a.txt": "2" });
  gitIn(dir, "update-ref", "refs/remotes/origin/main", base);
  const first = () => proofNote(dir)[0];
  expect(first()).toMatch(/^WARN No proof/);
  const proof = { tree: treeOf(dir), commit: "x", base, main: base, scope: "branch", finished: "", ok: true, checks: [{ check: "windows", state: "not covered", why: "" }, { check: "suite", state: "passed" }], failures: [], ran: [] };
  writeProof(dir, proof);
  expect(proofNote(dir)).toEqual([expect.stringMatching(/^OK/), "Not covered: windows."]);
  expect(gitIn(dir, "status", "--porcelain")).toBe("");
  writeFileSync(join(dir, "a.txt"), "3");
  expect(first()).toMatch(/^WARN .*haven't committed/);
  gitIn(dir, "commit", "-qam", "three");
  expect(first()).toMatch(/^WARN No proof/);
  // A message-only change keeps the tree, so the proof still holds; a newer main doesn't.
  gitIn(dir, "reset", "-q", "--hard", "HEAD~1");
  gitIn(dir, "commit", "-q", "--amend", "-m", "other words");
  expect(first()).toMatch(/^OK/);
  gitIn(dir, "checkout", "-qb", "release-fixture");
  expect.soft(first()).toMatch(/^WARN .*release/i);
  writeProof(dir, { ...proof, scope: "release" });
  expect(first()).toMatch(/^OK/);
  gitIn(dir, "checkout", "-q", "main");
  gitIn(dir, "update-ref", "-d", "refs/remotes/origin/main");
  expect(first()).toMatch(/^WARN .*origin\/main/);
  const newer = gitIn(dir, "commit-tree", "HEAD^{tree}", "-p", base, "-m", "parallel");
  gitIn(dir, "update-ref", "refs/remotes/origin/main", newer);
  expect.soft(first()).toMatch(/^WARN .*older main/);
  gitIn(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  expect(first()).toMatch(/^WARN .*older main/);
  gitIn(dir, "update-ref", "refs/remotes/origin/main", base);
  writeProof(dir, { ...proof, ok: false, failures: [{}] });
  expect(first()).toMatch(/^WARN .*1 failure/);
  // Damaged files read as no proof.
  writeFileSync(join(execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: dir, encoding: "utf8" }).trim(), "toolroll-ready", proof.tree + ".json"), "{");
  expect(first()).toMatch(/^WARN No proof/);
});

describe("the exact commit that will be pushed", () => {
  const SIGNED = "Co-Authored-By: Someone <someone@example.com>";
  /** A repository whose main holds this tree's own judges, with one commit on top that changes the gate list. */
  const pushed = (message: string) => {
    const scripts = join(dir, "scripts");
    mkdirSync(scripts, { recursive: true });
    for (const name of ["guard-checks.mjs", "gate-changes.mjs", "deploy-git.mjs", "gate-files.json"]) cpSync(join(ROOT, "scripts", name), join(scripts, name));
    const base = repoWith(dir, { "a.txt": "1" }, { "a.txt": "2" });
    gitIn(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    writeFileSync(join(scripts, "gate-files.json"), readFileSync(join(scripts, "gate-files.json"), "utf8") + "\n");
    gitIn(dir, "commit", "-qa", "--cleanup=verbatim", "-m", message);
    return { base, sha: gitIn(dir, "rev-parse", "HEAD").trim() };
  };

  test("a message that drops a disclosure fails, though the code and its proof are the same", () => {
    const told = "Change the list\n\nWhy.\n\nGate-change: scripts/gate-files.json — a new line\n" + SIGNED;
    const { sha } = pushed(told);
    expect(commitNote(dir, { sha, words: [] })).toEqual([expect.stringMatching(/^OK/)]);
    const tree = treeOf(dir);
    gitIn(dir, "commit", "-q", "--amend", "-m", "Release");
    expect(treeOf(dir)).toBe(tree);
    expect(commitNote(dir, { sha: gitIn(dir, "rev-parse", "HEAD").trim(), words: [] }).join("\n")).toMatch(/^FAIL .*gate changes[^]*gate-files\.json/);
  });

  test("a committed guard failure stops ready before it even needs the workflow files", () => {
    pushed("Change the list\n\nGate-change: scripts/gate-files.json — a new line");
    writeFileSync(join(dir, "scripts/sample.test.ts"), 'test.only("focused", () => {});\n');
    gitIn(dir, "add", "scripts/sample.test.ts");
    gitIn(dir, "commit", "-qm", "Focus a test");
    const ran = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), join(ROOT, "scripts/ready.mjs")], { cwd: dir, encoding: "utf8" });
    expect(ran.stdout, ran.stderr).toMatch(/guard checks first[^]*FAIL guard checks[^]*sample.test.ts[^]*Nothing else ran/i);
    expect(ran.status).toBe(1);
  });

  test("main's rules decide, never the branch's own", () => {
    const { sha } = pushed("Change the list");
    writeFileSync(join(dir, "scripts/gate-changes.mjs"), "process.exit(0);\n");
    gitIn(dir, "commit", "-qam", "Say yes to everything");
    for (const one of [sha, gitIn(dir, "rev-parse", "HEAD").trim()]) expect(commitNote(dir, { sha: one, words: [] })[0]).toMatch(/^FAIL .*gate changes/);
  });

  test("a private name is found in a message, an added line and a file name, and is never repeated", () => {
    const base = repoWith(dir, { "a.txt": "1", "old.txt": "Jeffrey" }, { "a.txt": "2" });
    gitIn(dir, "update-ref", "refs/remotes/origin/main", base);
    const words = ownWords({ machines: [{ host: "jeffrey@Build-Box.local" }], private: ["Acme"] }, { user: "jeffrey", home: "/x/jeffrey", host: "desk7.local" });
    expect(words).toEqual(["jeffrey", "desk7.local", "desk7", "build-box.local", "build-box", "acme"]);
    writeFileSync(join(dir, "acme.txt"), "fine\nssh JEFFREY@host\n");
    writeFileSync(join(dir, "b.txt"), "ok\n");
    gitIn(dir, "add", ".");
    gitIn(dir, "commit", "-qm", "Try it\n\nWorks on desk7.");
    const found = namesProblems(dir, { sha: "HEAD", main: base, words });
    expect(found).toEqual([expect.stringMatching(/^The message of \w+ has a private name of yours\.$/), expect.stringMatching(/^A file name in \w+ has a private name of yours\.$/), expect.stringMatching(/^A file with a private name, line 2, added in \w+, has a private name of yours\.$/)]);
    expect(found.join()).not.toMatch(/jeffrey|desk7/i);
    expect(namesProblems(dir, { sha: base, main: base, words })).toEqual([]);
  });

  test("a private name is found in every commit of the push, though a later one takes it out", () => {
    const base = repoWith(dir, { "a.txt": "1" }, { "a.txt": "2" }), words = ["jeffrey"];
    const commit = (message: string, files: Record<string, string | Buffer>) => {
      for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
      gitIn(dir, "add", "-A");
      gitIn(dir, "commit", "-qm", message);
      return gitIn(dir, "rev-parse", "--short", "HEAD").trim();
    };
    const found = () => namesProblems(dir, { sha: "HEAD", main: base, words });
    const added = commit("Add", { "a.txt": "1\n2\njeffrey\n" });
    commit("Take it out", { "a.txt": "1\n2\n" });
    expect(found()).toEqual([`a.txt:3, added in ${added}, has a private name of yours.`]);

    // Added only while merging: it is in neither side.
    gitIn(dir, "checkout", "-q", "-b", "side", base);
    commit("Side", { "b.txt": "b\n" });
    gitIn(dir, "checkout", "-q", "-");
    gitIn(dir, "merge", "-q", "--no-commit", "side");
    const merged = commit("Merge", { "b.txt": "b\njeffrey\n" , beef: "fine\n" });
    commit("Take that out", { "b.txt": "b\n" });
    expect(found()).toEqual(expect.arrayContaining([`b.txt:2, added in ${merged}, has a private name of yours.`]));
    expect(found()).toHaveLength(2);
    expect(found().join()).not.toMatch(/jeffrey/i);
  });

  test("no line, file or name of a file can hide a private name from the reader", () => {
    const base = repoWith(dir, { "a.txt": "1" }, { "a.txt": "2" }), words = ["jeffrey"];
    // Lines that read like a patch's own headers, a file git calls binary, and a name git would quote.
    writeFileSync(join(dir, "patch.txt"), "++ b/other.txt\n@@ -1 +900 @@\n++ jeffrey\n-- a/x\njeffrey\n");
    writeFileSync(join(dir, "data.bin"), Buffer.concat([Buffer.from([0, 1, 2, 10]), Buffer.from("jeffrey\n")]));
    writeFileSync(join(dir, "jeffrey é\tnotes.txt"), "fine\n");
    writeFileSync(join(dir, "last.txt"), "fine\njeffrey");
    gitIn(dir, "add", "-A");
    gitIn(dir, "commit", "-qm", "All of it");
    const id = gitIn(dir, "rev-parse", "--short", "HEAD").trim();
    const found = namesProblems(dir, { sha: "HEAD", main: base, words });
    expect(found).toHaveLength(5);
    expect(new Set(found)).toEqual(new Set([
      `A file name in ${id} has a private name of yours.`,
      ...["data.bin:2", "last.txt:2", "patch.txt:3", "patch.txt:5"].map(where => `${where}, added in ${id}, has a private name of yours.`),
    ]));
  });
});
