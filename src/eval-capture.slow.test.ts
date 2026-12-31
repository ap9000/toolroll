/**
 * `toolroll evals capture` (eval-capture.ts), on a throwaway repository: the same inputs write the same bytes, a case is
 * written only when the version before the fix fails and the fixed one passes, every refusal writes nothing, a crash
 * leaves nothing that reads as a case, and no draft is ever counted or read as validated.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { plain } from "../test/eval-worlds.js";
import { checkLaunchRoot, linuxFenceAvailable, macosFenceAvailable, RUN_FOLDER_PREFIXES, runFolders } from "./agent-fence.js";
import { captureCase, captureCommand, machineNames, openFix, privateValue, type CaptureAsk, type CaptureContext, type OpenedFix } from "./eval-capture.js";
import { fencedGradeRunner, gradeCase, type GradeRunner } from "./eval-oracle.js";
import { EVALS_ROOT, loadDraftCases, loadEvalSet, planCampaign, type EvalCase } from "./evals.js";
import { run } from "./exec.js";
import { openStore } from "./store.js";

const CLAMP = (body: string) => `import { whole } from "./whole.js";
import type { Unshipped } from "./elsewhere.js";
export type Range = { low: number; high: number };
export const describeRange = (range: Range, of?: Unshipped): string => \`\${range.low} to \${range.high}\${of === undefined ? "" : "!"}\`;
export const clamp = (value: number, range: Range, on = new Date(0)): { value: number; on: Date } => ({ value: ${body}, on });
`;
const CLAMP_TEST = `import { beforeEach, describe, expect, test } from "vitest";
import { clamp, describeRange } from "./clamp.js";
import { bounds } from "../test/bounds.js";
let range: { low: number; high: number };
beforeEach(() => { range = bounds(); });
describe("clamp", () => {
  test.each([[5, 5], [-3, 0], [40, 10]])("%i becomes %i", (given, wanted) => expect(clamp(given, range).value).toBe(wanted));
  test("keeps the day it was asked", () => { expect(clamp(3.7, range, new Date(86_400_000))).toMatchObject({ value: 4 }); });
  test("refuses nothing it can't read", () => expect(() => clamp(1, null as never)).toThrow());
});
test("says its range", () => { expect(describeRange(range)).toMatch(/to/); });
`;

const WRONG = "export const run = value => value;\n", RIGHT = "export const run = value => value + 1;\n";
// Put together here, so this file holds neither.
const key = ["AKIA", "Q7RT2MZLW9XKC4VB"].join(""), home = ["", "Users", "someone", "notes"].join("/");
/** Bugs that all land in one fix, so a test captures each without a commit of its own: before, after, the test's body. */
const BUGS: Record<string, [before: string | Buffer, after: string, body?: string]> = {
  keyed: [`// ${key}\n${WRONG}`, RIGHT],
  escaped: [`const kept = "\\n${key}";\n${WRONG}`, RIGHT],
  homely: [`// ${home}\n${WRONG}`, RIGHT],
  packed: [WRONG, `export const run = () => new TextEncoder().encode(["AKIA", "Q7RT2MZLW9XKC4VB"].join(""));\n`],
  bytes: [Buffer.from(`${WRONG}//\0`), RIGHT],
  big: [`${WRONG}//${"x".repeat(300_000)}\n`, RIGHT],
  flaky: ["export const run = value => Math.random() < 0.5 ? value : value + 1;\n", RIGHT, "for (let i = 0; i < 20; i++) run(i)"],
  // Right until ten days from now: whatever today is, some of the days a capture tries fall on each side.
  daily: [`export const run = value => Date.now() < ${Date.now() + 10 * 86_400_000} ? value : value + 1;\n`, RIGHT],
  clock: [WRONG, "export const run = value => value + Date.now();\n"],
  host: [WRONG, 'import { hostname } from "node:os";\nexport const run = () => hostname();\n'],
  account: [WRONG, 'import os from "node:os";\nexport const run = () => os.userInfo().username;\n'],
  engine: [WRONG, "export const run = () => process.versions.node;\n"],
  file: [WRONG, 'import { readFileSync } from "node:fs";\nexport const run = () => readFileSync("/etc/hosts", "utf8").length;\n', "try { run(1); } catch {}"],
  later: [WRONG, 'import { readFile } from "node:fs/promises";\nexport const run = async () => (await readFile(new URL("file:///etc/hosts"))).length;\n'],
  asks: [WRONG, RIGHT, "run(Date.now())"],
  asksHere: [WRONG, RIGHT, "run(process.version)"],
  says: [WRONG, RIGHT, 'run("built on Kestrel-Desk")'],
  same: [WRONG, RIGHT.replace("value + 1", "value === 7 ? 8 : value"), "run(1)"],
  mocked: [WRONG, RIGHT, "run(1); globalThis.nothing.here"],
  packaged: [`import "left-pad";\n${WRONG}`, RIGHT],
  loud: [WRONG, RIGHT, `throw new Error("\\u001b[2J\\u009b31mred\\u0007\\u202e ${key} " + "x".repeat(5000))`],
};
let dir: string, repo: string, fix: string, opened: OpenedFix;
const git = (...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: repo, encoding: "utf8" }).trim();
/** Write each file and commit them all; the commit's id. */
function commit(message: string, files: Record<string, string | Buffer>): string {
  for (const [path, body] of Object.entries(files)) { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), body); }
  git("add", "-A", "--", ...Object.keys(files));
  git("commit", "-q", "-m", message);
  return git("rev-parse", "HEAD");
}
const testOf = (name: string, body = "expect(run(1)).toBe(2)") => `import { expect, test } from "vitest";\nimport { run } from "./${name}.js";\ntest("it runs", () => { ${body}; });\n`;
/** One of BUGS, to capture. */
const known = (name: string): CaptureAsk => ({ fix, test: `src/${name}.test.js`, files: [`src/${name}.js`] });
/** A one-file bug and its fix, landed on main; the ask that captures it. */
function bug(name: string, before: string | Buffer, after: string | Buffer, body?: string): CaptureAsk {
  commit(`Add ${name}`, { [`src/${name}.js`]: before });
  const landed = commit(`Fix ${name}`, { [`src/${name}.js`]: after, [`src/${name}.test.js`]: testOf(name, body) });
  return { fix: landed, test: `src/${name}.test.js`, files: [`src/${name}.js`] };
}
const capture = (ask: CaptureAsk, over: Partial<CaptureContext> = {}) => captureCase(ask, { cwd: repo, databaseFile: null, runner: plain, ...(ask.fix === fix ? { opened } : {}), ...over });
const held = () => readdirSync(join(repo, "evals"), { recursive: true }).map(String).sort();
const asked = (): CaptureAsk => ({ fix, test: "src/clamp.test.ts", files: ["src/clamp.ts", "src/whole.ts"] });

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "so-eval-capture-")));
  repo = join(dir, "project");
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  cpSync(join(EVALS_ROOT, "cases", "paginate"), join(repo, "evals", "cases", "paginate"), { recursive: true });
  commit("Start", { "evals/manifest.json": '{ "v": 1, "cases": ["paginate"] }\n', "src/clamp.ts": CLAMP("Math.max(range.low, whole(value))"),
    "src/whole.ts": "export const whole = (value: number): number => Math.round(value);\n", "test/bounds.ts": "export const bounds = () => ({ low: 0, high: 10 });\n",
    ...Object.fromEntries(Object.entries(BUGS).map(([name, [before]]) => [`src/${name}.js`, before])) });
  symlinkSync("whole.ts", join(repo, "src", "linked.js"));
  git("add", "-A");
  git("commit", "-q", "-m", "The set");
  rmSync(join(repo, "src", "linked.js"));
  fix = commit("Clamp to the top of the range too (#12)", { "src/clamp.ts": CLAMP("Math.min(range.high, Math.max(range.low, whole(value)))"), "src/clamp.test.ts": CLAMP_TEST, "src/linked.js": RIGHT, "src/linked.test.js": testOf("linked"),
    ...Object.fromEntries(Object.entries(BUGS).flatMap(([name, [, after, body]]) => [[`src/${name}.js`, after], [`src/${name}.test.js`, testOf(name, body)]])) });
  opened = openFix({ fix }, { cwd: repo, databaseFile: null });
});
beforeEach(() => rmSync(join(repo, "evals", "drafts"), { recursive: true, force: true }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What the hidden check of a clamp draft says to this clamp.ts. */
async function grade(one: EvalCase, body: string): Promise<string> {
  const inputDir = mkdtempSync(join(dir, "in-"));
  mkdirSync(join(inputDir, "src"));
  writeFileSync(join(inputDir, "src", "clamp.ts"), body);
  writeFileSync(join(inputDir, "src", "whole.ts"), one.fixture["src/whole.ts"]!);
  return (await gradeCase({ caseDir: one.dir, evalsRoot: join(repo, "evals"), inputDir, timeoutMs: 20_000, runner: plain })).outcome;
}

describe("a captured case", () => {
  test("is the files before the fix and the calls its test makes, and the same bytes from any checkout, day or time zone", async () => {
    // Nothing in the working tree counts: only what was committed.
    writeFileSync(join(repo, "src", "clamp.ts"), "export const clamp = () => 'edited';\n");
    const first = await capture(asked());
    git("checkout", "-q", "--", "src/clamp.ts");
    expect(first).toMatchObject({ ok: true, value: { id: `clamp-${fix.slice(0, 8)}`, calls: 6, changed: 1 } });
    const { drafts, problems } = loadDraftCases(join(repo, "evals"));
    expect(problems).toEqual([]);
    expect(drafts).toMatchObject([{ validatedBy: null, title: "Clamp to the top of the range too", grade: { files: ["src/clamp.ts", "src/whole.ts"] } }]);
    expect(drafts[0]!.fixture["src/clamp.ts"]).toBe(CLAMP("Math.max(range.low, whole(value))"));
    const source = readFileSync(join(drafts[0]!.dir, "source.md"), "utf8");
    expect(source).toContain('clamp(40, {"low":0,"high":10})\n  should be {"value":10,"on":{"$":"date","v":0}}\n  was {"value":40,"on":{"$":"date","v":0}}');

    const other = join(dir, "other checkout"), zone = process.env["TZ"];
    git("worktree", "add", "-q", "--detach", other);
    process.env["TZ"] = "Pacific/Auckland";
    try { expect(await capture({ ...asked(), fix: undefined, pr: "12" }, { cwd: join(other, "src") })).toMatchObject({ ok: true }); }
    finally { if (zone === undefined) delete process.env["TZ"]; else process.env["TZ"] = zone; }
    expect(loadDraftCases(join(other, "evals")).drafts[0]!.version).toBe(drafts[0]!.version);
  });

  test("fails the version before the fix and passes the fixed one, and any other right answer", async () => {
    await capture(asked());
    const one = loadDraftCases(join(repo, "evals")).drafts[0]!;
    expect(await grade(one, one.fixture["src/clamp.ts"]!)).toBe("fail");
    expect(await grade(one, CLAMP("whole(value) > range.high ? range.high : whole(value) < range.low ? range.low : whole(value)"))).toBe("pass");
    // Its visible tests run as an agent runs them.
    expect(() => execFileSync(process.execPath, ["--test"], { cwd: join(one.dir, "fixture"), env: { PATH: process.env["PATH"] }, stdio: "pipe" })).not.toThrow();
  });

  test("checks a demand its test misses, once a person adds a call for it", async () => {
    // Right only for the one number the fix's test tries.
    const lazy = CLAMP("whole(value) === 40 ? 10 : Math.max(range.low, whole(value))"), call = { module: "src/clamp.ts", name: "clamp", args: [99, { low: 0, high: 10 }] };
    await capture({ ...asked(), id: "bare" });
    expect(await capture({ ...asked(), id: "added", calls: [call, call] })).toMatchObject({ ok: true, value: { calls: 7, added: 1, changed: 2 } });
    const { drafts } = loadDraftCases(join(repo, "evals"));
    expect(await Promise.all(["bare", "added"].map(id => grade(drafts.find(one => one.id === id)!, lazy)))).toEqual(["pass", "fail"]);
    const source = readFileSync(join(repo, "evals", "drafts", "added", "source.md"), "utf8");
    expect(source).toContain("With 1 call a person added.");
    expect(source).toContain("Every demand in the goal has a hidden check.");
  });

  test("comes from a revert, a later test, chosen tests, or the run whose pull request landed", async () => {
    const good = bug("undo", RIGHT, WRONG), later = commit("Prove undo", { "src/undo.later.test.js": `import { test } from "vitest";\nimport { run } from "./undo.js";\ntest("one", () => run(1));\ntest("two", () => { run(2); run(3); });\n` });
    git("revert", "--no-edit", good.fix!);
    const reverted = git("rev-parse", "HEAD");
    expect(await capture({ ...good, fix: reverted, test: "src/undo.later.test.js", testAt: later, only: "two" })).toMatchObject({ ok: true, value: { calls: 2, changed: 2 } });

    const store = openStore(join(dir, "orders.db")), now = new Date("2026-12-27T00:00:00.000Z");
    try {
      store.upsertProject(repo, "project", now);
      store.createTask({ id: "work", title: "work" }, now);
      const taskRef = store.refFor("built-in", "work").id;
      const route = store.routeAuthorityFor(taskRef, "builder", { provider: "claude", model: null });
      if (!route?.ok) throw new Error("no route");
      const run = store.startRun({ taskRef, leaseId: "l", runner: "worker", branch: "b", worktree: "/w", now, route: route.stamp });
      store.handle.prepare(`INSERT INTO publication (run, task_ref, github_repo, remote, base, head, head_sha, body_hash, draft, state, pr_number, created_at, updated_at)
        VALUES (?, ?, 'o/r', 'origin', 'main', 'b', 'x', 'x', 0, 'opened', 12, ?, ?)`).run(run, taskRef, now.toISOString(), now.toISOString());
      store.handle.prepare("UPDATE task_ref SET repo = ? WHERE id = ?").run(repo, taskRef);
      const from = (id: string) => captureCase({ ...asked(), fix: undefined, run: id }, { cwd: repo, databaseFile: null, store, runner: plain });
      expect(await from(String(run))).toMatchObject({ ok: true, value: { fix } });
      store.handle.prepare("UPDATE task_ref SET repo = '/elsewhere' WHERE id = ?").run(taskRef);
      expect(await from(String(run))).toMatchObject({ ok: false, message: expect.stringContaining("belongs to another project") });
    } finally { store.close(); }
  });
});

describe("what is refused writes nothing", () => {
  test.each<[string, () => CaptureAsk, RegExp]>([
    ["a key in the files", () => known("keyed"), /what looks like a key \(aws-access-key\)/],
    ["a key the source escapes", () => known("escaped"), /fixture\/src\/escaped\.js would hold what looks like a key/],
    ["a key in an answer", () => known("packed"), /answers hold what looks like a key/],
    ["someone's home folder", () => known("homely"), /someone's home folder/],
    ["a binary file", () => known("bytes"), /isn't a text file/],
    ["a file too big", () => known("big"), /over 256 KB/],
    ["a link", () => known("linked"), /is a link, not a file/],
    ["a fix that never landed", () => {
      git("checkout", "-q", "-b", "side");
      const ask = bug("side", WRONG, RIGHT);
      git("checkout", "-q", "main");
      return ask;
    }, /isn't on main/],
    ["a name in use by the set", () => ({ ...asked(), id: "paginate" }), /already exists in evals\/cases/],
    ["a name that leaves the folder", () => ({ ...asked(), id: "../cases/x" }), /--id is up to/],
    ["a bug that shows only sometimes", () => known("flaky"), /doesn't fail the same way every time/],
    ["a bug that shows only some days", () => known("daily"), /doesn't fail the same way every time/],
    ["a fix that follows the clock", () => known("clock"), /fixed version doesn't give the same answers/],
    ["a test that asks by the clock", () => known("asks"), /asks different things from run to run/],
    // Another computer would write other bytes, or this one's own details would be published.
    ["an answer that names this computer", () => known("host"), /same answers every time \(they follow the clock, chance or this computer\)/],
    ["an answer that names its user", () => known("account"), /same answers every time/],
    ["an answer that names its Node", () => known("engine"), /same answers every time/],
    ["an answer read from a file outside", () => known("file"), /same answers every time/],
    ["an answer read from one later", () => known("later"), /same answers every time/],
    ["a test that asks about this computer", () => known("asksHere"), /asks different things from run to run/],
    ["a test that says its name", () => known("says"), /answers hold the name of this computer or its user/],
    ["added calls that aren't a list of calls", () => ({ ...asked(), calls: [{ module: "src/clamp.ts", name: "clamp" }] }), /--calls names a JSON file/],
    ["an added call to another file", () => ({ ...asked(), calls: [{ module: "src/other.ts", name: "clamp", args: [] }] }), /--calls names a JSON file/],
    ["an added call to nothing", () => ({ ...asked(), calls: [{ module: "src/clamp.ts", name: "clamps", args: [1] }] }), /--calls: clamps\(1\) can't be checked/],
    ["a test the bug passes", () => known("same"), /same answers before and after/],
    ["a test that needs mocks", () => known("mocked"), /can't be replayed: "it runs"/],
    ["files that need a package", () => known("packaged"), /needs the package left-pad/],
    ["files that need another", () => ({ ...asked(), files: ["src/clamp.ts"] }), /also needs src\/whole\.ts/],
    ["a file the fix added", () => ({ ...asked(), test: "src/clamp.test.ts", files: ["src/clamp.ts", "src/new.ts"] }), /src\/new\.ts isn't in the project before the fix/],
    ["two ways to name the fix", () => ({ test: "src/clamp.test.ts", fix, pr: "12", id: "two" }), /Name the fix one way/],
    ["a pull request main never got", () => ({ ...asked(), fix: undefined, pr: "99" }), /No commit on main says it is pull request #99/],
  ])("%s", async (_name, ask, why) => {
    const made = ask(), before = held();
    expect(await capture(made, { names: ["kestrel-desk"], ...(made.pr === undefined ? {} : { opened: undefined! }) })).toMatchObject({ ok: false, message: expect.stringMatching(why) });
    expect(held()).toEqual(before);
  });

  test("what may not be published, in any value a call or an answer can hold", () => {
    const names = machineNames("Kestrel-Desk.local", "mira");
    expect(names).toEqual(["kestrel-desk.local", "kestrel-desk", "mira"]);
    // Shared names say nothing about one computer, and a very short one would refuse everything.
    expect(machineNames("Mac-mini.local", "runner").concat(machineNames("localhost", "jo"))).toEqual(["mac-mini.local"]);
    const bytes = (text: string, as: BufferEncoding = "utf8") => ({ $: "bytes", v: Buffer.from(text, as).toString("base64") });
    const found = (value: unknown) => privateValue([{ call: { args: [value] } }], names);
    for (const value of [key, `\u0007${key}`, { [`\u0001${key}`]: 1 }, bytes(key), bytes(key, "utf16le"), { $: "regexp", v: [`\\n${key}`, ""] }, { $: "map", v: [["k", key]] }]) expect(found(value), JSON.stringify(value)).toMatch(/what looks like a key/);
    for (const value of [`\u0001${home}`, { at: [home] }, bytes(home)]) expect(found(value), JSON.stringify(value)).toBe("someone's home folder");
    for (const value of ["on KESTREL-DESK.LOCAL", "xkestrel-desk2", { "mira": 1 }, "by Mira.", bytes("mira")]) expect(found(value), JSON.stringify(value)).toBe("the name of this computer or its user");
    for (const value of ["admiral", "miracle", "kestrel", 7, null, ["src/clamp.ts"]]) expect(found(value), JSON.stringify(value)).toBeNull();
  });

  test("something private that only a finished file would hold", async () => {
    const landed = bug("noted", WRONG, RIGHT);
    git("commit", "-q", "--amend", "-m", `Fix what ${home} says`);
    const before = held();
    expect(await capture({ ...landed, fix: git("rev-parse", "HEAD"), title: "Fix it", goal: "Fix it." })).toMatchObject({ ok: false, message: expect.stringMatching(/source\.md would hold someone's home folder/) });
    expect(held()).toEqual(before);
  });

  test("a case the oracle itself doesn't settle, though both versions answered alike every time; and no run may read the set", async () => {
    const denied: (readonly string[])[] = [], before = held();
    // Off a Mac that is the temporary folder itself, which other test files use meanwhile: this test gets its own.
    const temp = process.env["TMPDIR"], mine = join(dir, "temp");
    mkdirSync(mine);
    process.env["TMPDIR"] = mine;
    // What a run puts in the shared temporary folder is named as a launch's own: the guard keeps every other launch out
    // of those (below, with the real guard), and out of nothing else there.
    const seen = () => readdirSync(checkLaunchRoot()).filter(name => name.includes("eval") && !RUN_FOLDER_PREFIXES.some(prefix => name.startsWith(prefix))), earlier = new Set(seen());
    const runner: GradeRunner = async input => { denied.push(input.deny); expect(seen().filter(name => !earlier.has(name))).toEqual([]); const said = await plain(input); return input.cwd.includes("so-cmd-eval-grade-") ? { ...said, code: 1 } : said; };
    try { expect(await capture(asked(), { runner })).toMatchObject({ ok: false, message: expect.stringMatching(/The case doesn't hold: the fixed version didn't pass its hidden check/) }); }
    finally { if (temp === undefined) delete process.env["TMPDIR"]; else process.env["TMPDIR"] = temp; }
    expect(held()).toEqual(before);
    expect(denied).toHaveLength(16);
    for (const paths of denied) expect(paths).toContain(join(repo, "evals"));
    // On Linux the guard refuses to start anything that hides a path in another launch's folder.
    expect(denied.flat().filter(path => path.split(sep).some(name => RUN_FOLDER_PREFIXES.some(prefix => name.startsWith(prefix))))).toEqual([]);
  });

  test.each([["the test's calls", "so-cmd-eval-capture-", "The project's code couldn't be started: no guard here"], ["the grading", "so-cmd-eval-grade-", "The case couldn't be graded here: the graded program couldn't be started: no guard here. Nothing was captured."]])(
    "a guard that can't start says so, at %s", async (_what, folder, message) => {
      const runner: GradeRunner = async input => { if (input.cwd.includes(folder)) throw new Error("no guard here"); return plain(input); }, before = held();
      expect(await capture(asked(), { runner })).toEqual({ ok: false, message, suggest: [] });
      expect(held()).toEqual(before);
    });

  test("nothing the repository says reaches the terminal as it is: its errors, or a path that would run in a shell", async () => {
    const loud = await capture(known("loud"));
    expect(loud).toMatchObject({ ok: false, message: expect.stringMatching(/^The test can't be replayed: "it runs": red \[redacted\] x+/) });
    expect(loud.ok || loud.message.length).toBeLessThan(700);
    expect(loud.ok || loud.message).not.toMatch(/[\x00-\x1f\x7f-\x9f\p{Cf}]/u);

    commit("Add shell", { "src/shell.js": WRONG });
    const body = `import { test } from "vitest";\nimport { run } from "./shell.js";\ntest("it", () => run(1));\n`;
    const landed = commit("Fix shell", { "src/shell.js": RIGHT, "src/$(id).test.js": body, "src/a b.test.js": body, "src/shell.test.js": body, "-x.test.js": body.replace("./shell", "./src/shell") });
    expect(await capture({ fix: landed })).toMatchObject({ ok: false, suggest: ["--test src/shell.test.js --files src/shell.js"] });
    expect(await capture({ fix: landed, test: "src/$(id).test.js" })).toMatchObject({ ok: false, message: expect.stringContaining("--test is a path of"), suggest: [] });
  });

  test("evals that is a link to somewhere else", async () => {
    const linked = join(dir, "linked");
    git("worktree", "add", "-q", "--detach", linked);
    rmSync(join(linked, "evals"), { recursive: true });
    symlinkSync(join(repo, "evals"), join(linked, "evals"));
    const before = held();
    expect(await capture(asked(), { cwd: linked })).toMatchObject({ ok: false, message: expect.stringContaining("evals is a link") });
    expect(held()).toEqual(before);
  });

  test("a drafts folder that is a link: nothing is run, and one put there meanwhile isn't followed", async () => {
    const elsewhere = join(dir, "elsewhere"), link = () => symlinkSync(elsewhere, join(repo, "evals", "drafts"));
    mkdirSync(elsewhere);
    let ran = 0;
    const context: Partial<CaptureContext> = { runner: input => { ran++; return plain(input); } }, refused = { ok: false, message: expect.stringContaining("evals/drafts is a link") };
    link();
    expect(await capture(asked(), context)).toMatchObject(refused);
    expect(ran).toBe(0);
    rmSync(join(repo, "evals", "drafts"));
    expect(await capture(asked(), { ...context, beforePlace: link })).toMatchObject(refused);
    expect(ran).toBeGreaterThan(0);
    expect(readdirSync(elsewhere)).toEqual([]);
    rmSync(join(repo, "evals", "drafts"));
    expect(held().filter(name => name.startsWith("."))).toEqual([]);
  });
});

describe("a draft is never validated", () => {
  test("whatever the words, flags or environment say, and the set stays exactly its own cases", async () => {
    const said: string[] = [];
    const command = (...flags: [string, string | true][]) => captureCommand(["capture"], new Map([["fix", fix], ["test", "src/clamp.test.ts"], ["files", "src/clamp.ts,src/whole.ts"], ...flags]),
      { cwd: repo, databaseFile: null, runner: plain, write: line => said.push(line), json: true });
    for (const flag of ["validated-by", "validatedBy", "as", "yes"]) expect(await command([flag, "alex"])).toBe(2);
    expect(existsSync(join(repo, "evals", "drafts"))).toBe(false);
    // Calls to add come from a file; one that isn't there, or isn't JSON, is said.
    const more = join(dir, "calls.json");
    for (const body of [null, "[{"]) {
      if (body !== null) writeFileSync(more, body);
      expect(await command(["calls", more])).toBe(3);
      expect(JSON.parse(said.at(-1)!)).toMatchObject({ ok: false, message: expect.stringContaining("--calls names a JSON file") });
    }
    writeFileSync(more, JSON.stringify([{ module: "src/clamp.ts", name: "describeRange", args: [{ low: 1, high: 2 }] }]));
    process.env["VALIDATED_BY"] = process.env["TOOLROLL_EVAL_VALIDATED_BY"] = "alex";
    try { expect(await command(["goal", 'Fix it.", "validatedBy": "alex'], ["title", '"validatedBy": "alex"'], ["id", "sly"], ["calls", more])).toBe(0); }
    finally { delete process.env["VALIDATED_BY"]; delete process.env["TOOLROLL_EVAL_VALIDATED_BY"]; }
    expect(JSON.parse(said.at(-1)!)).toMatchObject({ ok: true, draft: true, validatedBy: null, added: 1 });
    const root = join(repo, "evals"), path = join(root, "drafts", "sly", "case.json"), { drafts } = loadDraftCases(root);
    expect(drafts.map(one => [one.id, one.validatedBy])).toEqual([["sly", null]]);

    const set = loadEvalSet(root);
    if (!set.ok) throw new Error(set.problem);
    const ran = (ask: Parameters<typeof planCampaign>[1], given = drafts) => { const plan = planCampaign(set, ask, given); return plan.ok ? [plan.plan.canonical, ...plan.plan.cases.map(one => one.id)] : plan.problem; };
    expect(ran({})).toEqual([true, "paginate"]);
    expect(ran({ diagnostic: true })).toEqual([false, "paginate"]);
    expect(ran({ cases: ["sly"] })).toBe("sly is a draft: add --diagnostic to run it");
    expect(ran({ cases: ["sly"], diagnostic: true })).toEqual([false, "sly"]);
    // A name written into a draft by hand is no validation: it stops being a draft and joins nothing.
    writeFileSync(path, readFileSync(path, "utf8").replace('"validatedBy": null', '"validatedBy": "alex"'));
    const claimed = loadDraftCases(root);
    expect(claimed).toEqual({ drafts: [], problems: ["draft sly: it says it's validated, but only a case in evals/cases can be"] });
    expect(ran({ cases: ["sly"], diagnostic: true }, claimed.drafts)).toBe("no case is named sly");
    expect(loadEvalSet(root)).toEqual(set);
  });
});

describe("writing", () => {
  test("two captures of one name at once: one whole draft, and the other is told", async () => {
    const both = await Promise.all([capture({ ...asked(), id: "once" }), capture({ ...asked(), id: "once" })]);
    expect(both.filter(one => one.ok)).toHaveLength(1);
    expect(both.find(one => !one.ok)).toMatchObject({ message: expect.stringContaining("already exists") });
    expect(loadDraftCases(join(repo, "evals"))).toMatchObject({ drafts: [{ id: "once" }], problems: [] });
    expect(held().filter(name => name.startsWith("."))).toEqual([]);
  });

  test("killed before it is in place: no draft, the set still reads, and the next capture clears what it left", async () => {
    const script = join(dir, "killed.mts"), at = (path: string) => JSON.stringify(fileURLToPath(new URL(path, import.meta.url)));
    writeFileSync(script, `import { spawnSync } from "node:child_process";
import { captureCase } from ${at("./eval-capture.ts")};
const runner = async ({ cwd, stdin }) => { const ran = spawnSync(process.execPath, ["probe.mjs"], { cwd, input: stdin, encoding: "utf8" }); return { code: ran.status ?? 1, stdout: ran.stdout, timedOut: false }; };
await captureCase(${JSON.stringify(asked())}, { cwd: ${JSON.stringify(repo)}, databaseFile: null, runner, beforePlace: () => process.kill(process.pid, "SIGKILL") });
`);
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), script], { stdio: "ignore" });
    expect(await new Promise(done => child.once("close", (_code, signal) => done(signal)))).toBe("SIGKILL");
    const left = held().filter(name => /^\.capture-[^/\\]+$/.test(name));
    expect(left).toHaveLength(1);
    expect(loadDraftCases(join(repo, "evals"))).toEqual({ drafts: [], problems: [] });
    expect(loadEvalSet(join(repo, "evals"))).toMatchObject({ ok: true, cases: [{ id: "paginate" }] });
    // A run stopped in the shared temporary folder is cleared the same way; one still going is not.
    const runs = [`so-cmd-eval-capture-${child.pid}-abc123`, `so-cmd-eval-grade-${child.pid}-abc123`, `so-cmd-eval-grade-${process.pid}-abc123`].map(name => join(checkLaunchRoot(), name));
    try {
      for (const path of runs) mkdirSync(path);
      expect(await capture(asked())).toMatchObject({ ok: true });
      expect(runs.map(path => existsSync(path))).toEqual([false, false, true]);
    } finally { for (const path of runs) rmSync(path, { recursive: true, force: true }); }
    expect(held().filter(name => name.startsWith("."))).toEqual([]);
  });
});

describe.skipIf(!(macosFenceAvailable() || linuxFenceAvailable()))("the command itself, with the real guard", () => {
  test("another launch running meanwhile, as a build does, can neither read nor change what a capture runs or grades", async () => {
    const databaseFile = join(dir, "launches", "orders.db"), own = realpathSync(mkdtempSync(join(checkLaunchRoot(), "so-cmd-eval-other-")));
    mkdirSync(dirname(databaseFile));
    writeFileSync(databaseFile, "");
    writeFileSync(join(own, "probe.mjs"), "");
    const tried = `const fs = require("node:fs"), at = process.argv[1], said = act => { try { act(); return "did"; } catch { return "refused"; } };
      console.log(JSON.stringify([() => fs.readdirSync(at), () => fs.readFileSync(at + "/probe.mjs"), () => fs.appendFileSync(at + "/probe.mjs", "//"), () => fs.writeFileSync(at + "/new", "")].map(said)));`;
    const other = async (at: string): Promise<unknown> => JSON.parse((await run(process.execPath, ["-e", tried, at], { cwd: own, timeoutMs: 20_000, guard: { databaseFile, runFolders: runFolders(own) }, confinement: "required" })).stdout);
    const met = new Map<string, unknown>();
    const runner: GradeRunner = async input => {
      const kind = /so-cmd-eval-[a-z]+/.exec(input.cwd)![0];
      if (!met.has(kind)) { met.set(kind, null); met.set(kind, await other(input.cwd)); }
      return fencedGradeRunner(input);
    };
    try {
      expect(await other(own)).toEqual(["did", "did", "did", "did"]);
      expect(await capture(asked(), { runner, databaseFile })).toMatchObject({ ok: true });
      const none = ["refused", "refused", "refused", "refused"];
      expect(Object.fromEntries(met)).toEqual({ "so-cmd-eval-capture": none, "so-cmd-eval-grade": none });
    } finally { rmSync(own, { recursive: true, force: true }); }
  });

  test("captures from the checkout it is run in, and the project's code can write nothing outside its own folder", async () => {
    const escaped = join(dir, "escaped"), state = join(dir, "state");
    mkdirSync(state);
    const landed = bug("reach", WRONG, RIGHT, `try { writeFileSync(${JSON.stringify(escaped)}, "out"); } catch {} run(1)`);
    commit("Reach out", { "src/reach.test.js": `import { writeFileSync } from "node:fs";\n${readFileSync(join(repo, "src", "reach.test.js"), "utf8")}` });
    const testAt = git("rev-parse", "HEAD");
    // Without the guard the same code does get out.
    expect(await capture({ ...landed, testAt, id: "unguarded" })).toMatchObject({ ok: true });
    expect(existsSync(escaped)).toBe(true);
    rmSync(escaped);
    const evals = (...args: string[]) => {
      const ran = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./bin.ts", import.meta.url)), "evals", ...args, "--json", "--db", join(state, "orders.db")], { cwd: join(repo, "src"), encoding: "utf8" });
      // What the command itself said, whole: its reason is all there is to go on where only CI can run it.
      expect(ran.status, `evals ${args[0]} ended with ${ran.status ?? ran.signal}\n${ran.stdout}\n${ran.stderr}`).toBe(0);
      return JSON.parse(ran.stdout) as Record<string, unknown>;
    };
    expect(evals("capture", "--fix", landed.fix!, "--test", landed.test!, "--test-at", testAt, "--files", landed.files!.join(","))).toMatchObject({ ok: true, command: "evals capture", draft: true, calls: 1, changed: 1 });
    expect(existsSync(escaped)).toBe(false);
    // The installed set and its drafts, told apart.
    const shown = evals("cases") as { cases: { draft: boolean }[]; drafts: { id: string; draft: boolean }[] };
    expect(shown.cases.some(one => one.draft)).toBe(false);
    expect(shown.drafts.map(one => [one.id, one.draft])).toEqual(loadDraftCases().drafts.map(one => [one.id, true]));
  });
});
