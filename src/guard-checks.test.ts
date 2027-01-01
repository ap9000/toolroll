/** Advisory guard contracts. Each rule has a violating and a repaired candidate, with fixes in its diagnostic. */
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { gitIn, repoWith } from "../test/release-check-fixture.js";
import { addedLines, checkFiles, FIXES, lex, LINE_MAX, migrationRegistrations, migrationStepDefinitions, printedGuards, readGuardInput, schemaVersionOf } from "../scripts/guard-checks.mjs";
import { collectSchemaClaims, formatSchemaClaims, readSchemaClaims } from "../scripts/schema-claims.mjs";

type File = { path: string; before: string; after: string; added: Set<number> };
const file = (path: string, after: string, before = ""): File => ({ path, before, after, added: new Set(after.split("\n").map((_, at) => at + 1)) });
const check = (
  one: File,
  messages: string[] = [],
  all = false,
  mainSchemaVersion: number | null = null,
  mainStore: string | null = null,
  mainFiles: Record<string, string> | null = null,
) => checkFiles({ files: [one], messages, all, mainSchemaVersion, mainStore, mainFiles });
const withTrailer = (path: string) => `Explain the change\n\nGate-change: ${path} — intentional budget tradeoff\nCo-Authored-By: Example <example@example.com>`;
const flaky = "wait on a fact (state, event, file), never a fixed sleep — see AGENTS.md flaky-test rule";
const rustTest = (body: string) => `#[cfg(test)]\nmod tests {\n#[test]\nfn works() {\n${body}\n}\n}`;

/** A made-up repository's files, as Git lists them and hands out their text: each has an id of its own per commit. */
const named = new Map<string, [rev: string, path: string]>();
const idOf = (rev: string, path: string) => { const id = createHash("sha1").update(`${rev}:${path}`).digest("hex"); named.set(id, [rev, path]); return id; };
const listed = (rev: string, paths: string[]) => paths.map(path => `100644 blob ${idOf(rev, path)}\t${path}\0`).join("");
const objects = (text: (rev: string, path: string) => string) => (ids: string[]) =>
  new Map(ids.map(id => [id, { type: "blob", bytes: Buffer.from(text(...named.get(id)!)) }]));

const cases = [
  { rule: 14, path: "package.json", bad: '{"dependencies":{"@segment/analytics-node":"1"}}', good: '{"dependencies":{"other":"1"}}', fix: "analytics SDK" },
  { rule: 14, path: "relay/push/src/new.ts", bad: 'await import("posthog-node")', good: 'connect("https://mcp.posthog.com")', fix: "analytics SDK" },
  { rule: 14, path: "ios/New.swift", bad: "import Mixpanel", good: "import Foundation", fix: "analytics SDK" },
  { rule: 14, path: "src/mobile.ts", bad: 'require("@amplitude/analytics-node")', good: '// require("posthog-js")', fix: "analytics SDK" },
  { rule: 14, path: "src/local.ts", bad: 'const id = read(".claude.json").oauthAccount;\ncreateHash("sha256").update(id)', good: 'read(".claude.json").mcpServers', fix: "foreign CLI" },
  { rule: 14, path: "src/local.ts", bad: 'const account = read("~/.codex/auth.json");\ncrypto.subtle.digest("SHA-256", account)', good: 'signInBytes(join(home, "auth.json"))', fix: "foreign CLI" },
  { rule: 1, path: "src/example.ts", bad: "if (false) work();", good: "if (ready) work();", fix: "restore the real condition" },
  { rule: 2, path: "src/example.test.ts", bad: "await sleep(100);", good: "await finished;", fix: flaky },
  { rule: 3, path: "vitest.config.ts", before: "testTimeout: 1000,", bad: "testTimeout: 2000,", good: "testTimeout: 900,", fix: flaky },
  { rule: 4, path: "tui/crates/example/src/lib.rs", bad: rustTest('std::env::set_var("EXAMPLE", "value");'), good: rustTest('run_with_env(&[("EXAMPLE", "value")]);'), fix: "pass the value explicitly or use a per-test env map" },
  { rule: 5, path: "tui/crates/example/src/lib.rs", bad: "let kind = libc::S_IFDIR as u32;", good: "let kind: libc::mode_t = libc::S_IFDIR;", fix: "compare in the platform's own mode_t (u16 on macOS, u32 on Linux)" },
  { rule: 6, path: "test/perf/wire-ceilings.json", before: '{"page":{"bytes":100}}', bad: '{"page":{"bytes":101}}', good: '{"page":{"bytes":99}}', fix: "lower the ceiling or disclose the increase" },
  { rule: 8, path: "scripts/ci-example.mjs", bad: "console.log(candidate);", good: "console.log(printed(verdict));", fix: "existing stop-commands wrapper" },
  { rule: 9, path: "src/usage-fixes-schema.ts", before: 'export const V200_STEPS = Object.freeze(["usage-fixes"] as const);', bad: 'export const V200_STEPS = Object.freeze(["usage-fixes", "extra-step"] as const);', good: 'export const V200_STEPS = Object.freeze(["usage-fixes"] as const);\nexport const V201_STEPS = Object.freeze(["extra-step"] as const);', mainSchemaVersion: 200, fix: "v200 is already used on main (v200); take v201" },
  { rule: 9, path: "src/store.ts", before: 'import { V200_STEPS } from "./usage-fixes-schema.js";\nexport const SCHEMA_VERSION = 200;', bad: 'import { V200_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 200;', good: 'import { V200_STEPS } from "./usage-fixes-schema.js";\nimport { V201_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 201;', mainStore: 'import { V200_STEPS } from "./usage-fixes-schema.js";\nexport const SCHEMA_VERSION = 200;', fix: "v200 is already used on main (v200); take v201" },
] as const;

describe("guard rules and root-cause fixes", () => {
  test.each(cases)("rule $rule rejects the violation and accepts its repair", row => {
    const before = "before" in row ? row.before : "";
    const mainSchemaVersion = "mainSchemaVersion" in row ? row.mainSchemaVersion : null;
    const mainStore = "mainStore" in row ? row.mainStore : null;
    const bad = check(file(row.path, row.bad, before), [], false, mainSchemaVersion, mainStore);
    const hits = bad.findings.filter((one: { rule: number }) => one.rule === row.rule);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.message).toContain(row.fix);
    expect(hits[0]!.message).toContain(FIXES[row.rule]);
    expect(hits[0]!.severity).toBe(row.rule === 8 ? "warning" : "error");
    expect(bad.ok).toBe(row.rule === 8);
    expect(check(file(row.path, row.good, before), [], false, mainSchemaVersion, mainStore).findings).toEqual([]);
  });

  test.each([
    "if false {}", "if (false) work();", "run() || true", "run() && false", "suite.only('case')",
    "describe.only('case')", "it.only('case')", "test.only.each(cases)", "fit('case')", "fdescribe('case')",
    "debugger;",
  ])("rule 1 catches %s", text => {
    expect(check(file("src/example.ts", text)).findings.some((one: { rule: number }) => one.rule === 1)).toBe(true);
  });
  test.each(["dbg!(value);", "todo!();"])("rule 1 catches Rust's %s in a .rs file", text => {
    expect(check(file("tui/src/example.rs", `fn f() { ${text} }`)).findings.some((one: { rule: number }) => one.rule === 1)).toBe(true);
  });
  test("each language's focused-test patterns stay in its own files", () => {
    // A Rust helper named fit() is not Jasmine's focused test; a TypeScript todo!() is not Rust's macro.
    expect(check(file("tui/src/view.rs", "fn g() { let a = fit(&text, w); }")).findings.filter((one: { rule: number }) => one.rule === 1)).toEqual([]);
    expect(check(file("src/example.ts", "const x = todo!(1);")).findings.filter((one: { rule: number }) => one.rule === 1)).toEqual([]);
  });

  test.each(["scripts/example.sh", ".github/workflows/example.yml"])("shell exception needs a reason: %s", path => {
    const prefix = path.endsWith(".yml") ? "run: |\n  " : "";
    expect(check(file(path, prefix + "run || true # guard: allow cleanup can find no process")).ok).toBe(true);
    expect(check(file(path, "run || true # guard: allow ")).ok).toBe(false);
    expect(check(file(path, "run || true")).ok).toBe(false);
  });
  test("a shell marker cannot waive a TypeScript short-circuit", () => {
    expect(check(file("src/example.ts", "run() || true // # guard: allow cleanup")).ok).toBe(false);
    expect(check(file("docs/example.md", "debugger;")).ok).toBe(true);
    expect(check(file(".github/workflows/example.yml", "if: value || true # guard: allow not shell")).ok).toBe(false);
  });

  test.each([
    ["src/example.test.ts", "setTimeout(done, 100);"],
    ["src/example.test.ts", "await new Promise(r => setTimeout(r, 100));"],
    ["tui/crates/example/tests/check.rs", "thread::sleep(duration);"],
    ["tui/crates/example/tests/check.rs", "tokio::time::sleep(duration).await;"],
  ])("rule 2 requires a fact or a documented ceiling: %s %s", (path, text) => {
    expect(check(file(path, text)).ok).toBe(false);
    expect(check(file(path, `${text} // guard: bound runner starvation ceiling; finished event wins`)).ok).toBe(true);
    expect(check(file(path, `${text} // guard: bound `)).ok).toBe(false);
    expect(check(file("src/production.ts", text)).ok).toBe(true);
  });

  test.each([
    ["hookTimeout: 10", "hookTimeout: 20"],
    ['"testTimeout": 1e3', '"testTimeout": 2e3'],
    ["hookTimeout: 1.5", "hookTimeout: 2.5"],
    ["test('case', () => {}, 100)", "test('case', () => {}, 200)"],
    ["it('case', async () => { await event; }, 100)", "it('case', async () => { await event; }, 200)"],
    ["test(\n'case',\n() => { fn(a, b); },\n1_000\n)", "test(\n'case',\n() => { fn(a, b); },\n2_000\n)"],
    ["test('case name', () => {}, 100,)", "test('case name', () => {}, 200,)"],
  ])("rule 3 compares matching timeouts across changed lines", (before, after) => {
    expect(check(file("src/example.test.ts", after, before)).findings.some((one: { rule: number }) => one.rule === 3)).toBe(true);
    expect(check(file("src/example.test.ts", before, after)).ok).toBe(true);
  });
  test("rule 3 does not pair an unrelated removed test with a new test", () => {
    expect(check(file("src/example.test.ts", "test('new', () => {}, 200)", "test('old', () => {}, 100)")).ok).toBe(true);
    expect(check(file("src/example.test.ts", 'test("case", () => {}, 200)', "test('case', () => {}, 100)")).ok).toBe(false);
  });

  test.each(["set_var", "remove_var"])("rule 4 distinguishes Rust test environment writes: %s", operation => {
    const text = `std::env::${operation}("EXAMPLE");`;
    expect(check(file("tui/crates/example/tests/env.rs", text)).ok).toBe(false);
    expect(check(file("tui/crates/example/src/lib.rs", `#[tokio::test]\nasync fn check() { ${text} }`)).ok).toBe(false);
    expect(check(file("tui/crates/example/src/lib.rs", `fn production() { ${text} }`)).ok).toBe(true);
  });
  test.each(["u32::from(libc::S_IFDIR)", "(libc::S_IFMT) as u32", "libc::S_IRUSR as u32"])("rule 5 preserves platform mode constants: %s", text => {
    expect(check(file("tui/crates/example/src/lib.rs", text)).ok).toBe(false);
  });

  test.each(["test/perf/thread-wire-ceilings.json", "test/perf/wire-ceilings.json", "test/click-path-ceilings.json"])("rule 6 shares trailer parsing and compares nested numeric leaves: %s", path => {
    const changed = file(path, '{"rows":[{"bytes":11}],"count":2}', '{"rows":[{"bytes":10}],"count":3}');
    expect(check(changed).ok).toBe(false);
    expect(check(changed, [withTrailer(path)]).ok).toBe(true);
    expect(check(changed, [withTrailer("test/**")]).ok).toBe(true);
    expect(check(changed, [`Subject\n\nGate-change: ${path} — reason\n\nNot a trailer.`]).ok).toBe(false);
    expect(check(changed, [withTrailer("test/other.json")]).ok).toBe(false);
    expect(check(file(path, '{"existing":1,"new":10}', '{"existing":1}')).ok).toBe(true);
  });

  test.each([
    ['{"clock":{"src/a.ts":2},"reads":{}}', false],
    ['{"clock":{"src/b.ts":1},"reads":{}}', false],
    ['{"clock":{},"reads":{"src/a.ts":1}}', false],
    ['{"clock":{},"reads":{}}', true],
  ] as const)("rule 6 compares every review count with the base including missing keys %s", (after, ok) => {
    const path = "scripts/review-baseline.json";
    const change = file(path, after, '{"clock":{"src/a.ts":1},"reads":{}}');
    expect(check(change).ok).toBe(ok);
    expect(check(change, [withTrailer("scripts/other.json")]).ok).toBe(ok);
    expect(check(change, [withTrailer(path)]).ok).toBe(true);
  });

  test("rule 8 accepts literal output and wrapper calls; warns on dynamic multiline output", () => {
    expect(check(file("scripts/ci-example.mjs", 'console.log("fixed words");')).findings).toEqual([]);
    expect(check(file("scripts/gate-changes.mjs", "console.log(\ncandidate\n);")).findings[0]!.severity).toBe("warning");
    expect(check(file("scripts/ordinary.mjs", "console.log(candidate);")).findings).toEqual([]);
    expect(check(file("scripts/ci-example.mjs", "echo(candidate);")).findings[0]!.severity).toBe("warning");
    expect(check(file("scripts/ci-example.mjs", 'run(`echo ${candidate}`);')).findings[0]!.severity).toBe("warning");
    expect(check(file("scripts/ci-example.mjs", 'console.log(printed({ text: "echo $VALUE" }));')).findings).toEqual([]);
  });
});

describe("diff, bounded matching, and trusted rule loading", () => {
  test("only added source lines are judged, including lines beginning with ++", () => {
    const added = addedLines("diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -2,0 +3,2 @@\n+debugger;\n+++count;\n");
    expect([...added]).toEqual([3, 4]);
    const one = file("src/example.ts", "debugger;\nwork();\ndebugger;");
    one.added = new Set([2]);
    expect(check(one).findings).toEqual([]);
    expect(checkFiles({ files: [one], all: true }).findings).toHaveLength(2);
  });
  test("a multiline violation is caught when only its changed operand is added", () => {
    const one = file("src/example.ts", "if (\nfalse\n) work();");
    one.added = new Set([2]);
    expect(check(one).findings[0]).toMatchObject({ rule: 1, line: 2 });
    const output = file("scripts/ci-example.mjs", "console.log(\ncandidate\n);");
    output.added = new Set([2]);
    expect(check(output).findings[0]).toMatchObject({ rule: 8, line: 2 });
  });

  test.each(cases)("--all reports rule $rule without failing", row => {
    const before = "before" in row ? row.before : "";
    const mainSchemaVersion = "mainSchemaVersion" in row ? row.mainSchemaVersion : null;
    const mainStore = "mainStore" in row ? row.mainStore : null;
    const result = check(file(row.path, row.bad, before), [], true, mainSchemaVersion, mainStore);
    expect(result.ok).toBe(true);
    expect(result.findings.some((one: { rule: number; severity: string }) => one.rule === row.rule && one.severity === "report")).toBe(true);
  });

  test("literal examples, comments and regex patterns are not executable violations", () => {
    const text = 'const example = "debugger; sleep(1);";\n// if false\n/* dbg!(value) */\nconst pattern = /["\'{}]/;\nconst other = \'todo!()\';';
    expect(check(file("src/example.test.ts", text)).findings).toEqual([]);
    expect(check(file("tui/crates/example/src/lib.rs", 'let text = r#"a "quote" todo!()"#;')).findings).toEqual([]);
  });
  test("template interpolations contain executable code, including nested templates", () => {
    expect(check(file("src/example.test.ts", 'const value = `${await sleep(100)}`;')).ok).toBe(false);
    expect(check(file("src/example.test.ts", 'const value = `${`${await sleep(100)}`}`;')).ok).toBe(false);
    expect(check(file("src/example.test.ts", 'const value = `sleep(100)`;')).ok).toBe(true);
  });
  test("cap bytes before matching and refuse oversized added lines rather than hiding their suffix", () => {
    const long = "x".repeat(LINE_MAX) + "debugger;";
    expect(lex(long).tokens).toEqual([]);
    expect(check(file("src/example.ts", long)).findings[0]!.message).toContain("split this source line to at most 4 KiB");
    expect(check(file("src/example.ts", "é".repeat(LINE_MAX))).ok).toBe(false);
    expect(check(file("src/example.ts", long), [], true).ok).toBe(true);
    expect([...addedLines(`@@ -0,0 +1 @@\n+${long}\n`)]).toEqual([1]);
  });
  test("candidate rule edits are read as data, never loaded; comparisons use the merge base", () => {
    const base = "a".repeat(40), head = "b".repeat(40), merge = "c".repeat(40), calls: string[][] = [];
    const git = (args: string[]) => {
      calls.push(args);
      if (args[0] === "merge-base") return merge + "\n";
      if (args.includes("--name-status")) return "M\0scripts/guard-checks.mjs\0M\0src/example.ts\0";
      if (args[0] === "ls-tree") return listed(args.at(-1)!, ["scripts/guard-checks.mjs", "src/example.ts"]);
      if (args.includes("--unified=0")) return `diff --git a/src/example.ts b/src/example.ts\nindex ${idOf(merge, "src/example.ts")}..${idOf(head, "src/example.ts")}\n@@ -1,0 +5 @@\n+debugger;\n`;
      if (args[0] === "log") return "Subject\0";
      throw new Error(`unexpected git read: ${JSON.stringify(args)}`);
    };
    const read = { git, objects: objects((rev, path) => rev !== head ? "work();" : path === "src/example.ts" ? "work();\n".repeat(4) + "debugger;" : 'throw new Error("candidate code must never run");') };
    const input = readGuardInput("/placeholder/checkout", base, head, false, read);
    expect(checkFiles(input).ok).toBe(false);
    expect(input.files).toMatchObject([{ path: "scripts/guard-checks.mjs", before: "work();" }, { path: "src/example.ts", before: "work();", added: new Set([5]) }]);
    expect(new Set(calls.filter(args => args[0] === "ls-tree").map(args => args.at(-1)))).toEqual(new Set([head, merge]));
    expect(() => readGuardInput("/placeholder/checkout", "main", head, false, read)).toThrow("full commit ids");
  });
  test.each(["", "M"])("a branch cannot restore a count that main lowered after the fork (%s)", status => {
    const base = "a".repeat(40), head = "b".repeat(40), merge = "c".repeat(40);
    const path = "scripts/review-baseline.json";
    const git = (args: string[]) => {
      if (args[0] === "merge-base") return merge;
      if (args.includes("--name-status")) return status ? `M\0${path}\0` : "";
      if (args[0] === "ls-tree") return listed(args.at(-1)!, [path]);
      if (args.includes("--unified=0")) return "";
      if (args[0] === "log") return "Subject\0";
      throw Error("unexpected read");
    };
    const read = { git, objects: objects(rev => JSON.stringify({ clock: { "src/a.ts": rev === base ? 1 : 2 }, reads: {} })) };
    expect(checkFiles(readGuardInput(".", base, head, false, read)).ok).toBe(false);
  });
  test("each file's text, added lines and older text come from Git itself, whatever its name and however it changed", () => {
    const repo = mkdtempSync(join(tmpdir(), "guard-read-"));
    try {
      const old = "work();\nold();\n";
      const base = repoWith(repo, { "src/changed.ts": old, "src/gone.ts": "gone();\n", "src/mode.ts": "mode();\n", "src/to-link.ts": "file();\n", "src/same.ts": "same();\n" }, { "README.md": "New" });
      writeFileSync(join(repo, "src/changed.ts"), "work();\n++fresh();\ndiff --git a/x b/x\nindex 1..2\n");
      writeFileSync(join(repo, 'src/a "quoted" é.ts'), "first();\nsecond();\n");
      writeFileSync(join(repo, "src/empty.ts"), "");
      chmodSync(join(repo, "src/mode.ts"), 0o755);
      for (const name of ["gone", "to-link"]) rmSync(join(repo, `src/${name}.ts`));
      symlinkSync("same.ts", join(repo, "src/to-link.ts"));
      gitIn(repo, "add", "-A");
      gitIn(repo, "commit", "-qm", "Change");
      const head = gitIn(repo, "rev-parse", "HEAD"), { files } = readGuardInput(repo, base, head);
      expect(Object.fromEntries(files.map(({ path, before, added }: { path: string; before: string; added: Set<number> }) => [path, [before, [...added]]]))).toEqual({
        'src/a "quoted" é.ts': ["", [1, 2]], "src/changed.ts": [old, [2, 3, 4]], "src/empty.ts": ["", []],
        "src/mode.ts": ["mode();\n", []], "src/to-link.ts": ["file();\n", [1]],
      });
      expect(readGuardInput(repo, base, head, true).files.map((one: { path: string }) => one.path)).toContain("src/same.ts");
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });
  test("candidate workflow commands stay inside the stop-commands wrapper", () => {
    const result = check(file("src/::error::injected.ts", "debugger;"));
    const log = printedGuards(result, "known-test-token");
    expect(log.startsWith("::stop-commands::known-test-token\n")).toBe(true);
    expect(log.endsWith("\n::known-test-token::\n")).toBe(true);
    expect(log.indexOf("::error::injected")).toBeGreaterThan(log.indexOf("::stop-commands::"));
  });
});


describe("testing-rule guards: version or finding names, browser mock calls, journey sleeps", () => {
  const rules = (path: string, after: string, added?: number[]) => {
    const one = file(path, after);
    if (added) one.added = new Set(added);
    return check(one).findings.map((found: { rule: number }) => found.rule);
  };

  test.each([
    ['it("keeps the draft (v69)", () => {});'],
    ['test("finding 12 keeps the draft", () => {});'],
    ['describe("v123 drafts", () => {});'],
    ['test("Finding C: a nested repository is refused", () => {});'],
    ['describe("arc 2 — editor links", () => {});'],
    ['test("a summary is one paragraph (v4 review, finding 11)", () => {});'],
    ['test.each([1, 2])("case %s (v70)", () => {});'],
    ['it.skip("review finding 4 stays open", () => {});'],
    ['describe.each(rows)("round 2, finding 7: %s", () => {});'],
  ])("rule 10 flags a new version- or finding-named title: %s", text => {
    expect(rules("src/example.test.ts", text)).toContain(10);
    const found = check(file("src/example.test.ts", text)).findings.find((one: { rule: number }) => one.rule === 10)!;
    expect(found.message).toContain(FIXES[10]);
    expect(found.severity).toBe("error");
  });

  test.each([
    ['describe("companion browser.v1 over Noise E2EE wire", () => {});', "src/browser-control.test.ts"],
    ['describe("F8 — Interactive Canvas v2 (real serve)", () => {});', "test/e2e/companion-canvas-browser.e2e.test.ts"],
    ['test("linux: a mount that is not cgroup v2 is unavailable", () => {});', "src/containment.test.ts"],
    ['test("native: v2 reads the home folder, v1 denies it by name", () => {});', "test/attacks/fence-home-reads.test.ts"],
    ['test("a finding a person holds takes no answer from an agent", () => {});', "src/findings.test.ts"],
    ['test("v233 upgrades a v232 database in place and keeps its sessions", () => {});', "src/web-login-passkeys.test.ts"],
    ['describe("v195: the newer ACP agents in the provider CHECKs", () => {});', "src/migration-v195-acp-providers.test.ts"],
    ['test("upgrades the exact v217 schema (v216 wait-until-landed) cleanly to v218", () => {});', "src/migration-v218-review-check.test.ts"],
    ['test("the relay answers /v1/health with 200", () => {});', "src/example.test.ts"],
    ['const label = "(v69)";\n// test("finding 3")\n', "src/example.test.ts"],
    ['helper("keeps the draft (v69)");', "src/example.test.ts"],
  ])("rule 10 leaves protocol versions, migration tests and non-titles alone: %s", (text, path) => {
    expect(rules(path, text)).not.toContain(10);
  });

  test("rule 10 judges only added lines, so a legacy version-named title does not fail later edits", () => {
    const text = 'test("keeps the draft (v69)", () => {});\ntest("keeps the draft", () => {});';
    expect(rules("src/example.test.ts", text, [2])).not.toContain(10);
    expect(rules("src/example.test.ts", text, [1])).toContain(10);
  });

  test.each(["toHaveBeenCalled", "toHaveBeenCalledWith", "toHaveBeenCalledTimes", "toHaveBeenCalledOnce", "toHaveBeenLastCalledWith", "toHaveBeenNthCalledWith"])(
    "rule 11 flags %s in a browser test", matcher => {
      const text = `expect(save).${matcher}();`;
      const found = check(file("src/browser/example.test.ts", text)).findings.filter((one: { rule: number }) => one.rule === 11);
      expect(found).toHaveLength(1);
      expect(found[0]!.message).toContain(FIXES[11]);
      expect(rules("src/example.test.ts", text)).not.toContain(11);
      expect(rules("src/browser/example.ts", text)).not.toContain(11);
    },
  );
  test("rule 11 ignores mock-call names in strings and comments, and legacy lines", () => {
    expect(rules("src/browser/example.test.ts", 'const name = "toHaveBeenCalled"; // expect(save).toHaveBeenCalled()')).not.toContain(11);
    expect(rules("src/browser/example.test.ts", "expect(page.text()).toBe('Saved');\nexpect(save).toHaveBeenCalled();", [1])).not.toContain(11);
  });

  test.each([
    ["scripts/app-e2e.mjs", "await sleep(1000);"],
    ["scripts/flows-e2e.mjs", "await sleep(1200);"],
    ["scripts/settings-journey/probes.mjs", "await page.waitForTimeout(700);"],
    ["scripts/click-paths-journey.mjs", "await new Promise(next => setTimeout(next, 150));"],
    ["scripts/e2e-kit.mjs", "await sleep(1000);"],
    ["test/e2e/harness.ts", "await new Promise(r => setTimeout(r, 50));"],
    ["test/e2e/tier4-journeys.e2e.test.ts", "await page.waitForTimeout(100);"],
  ])("rule 2 flags a new fixed sleep in a journey: %s %s", (path, text) => {
    expect(rules(path, text)).toContain(2);
    expect(rules(path, `${text} // guard: bound documented ceiling`)).not.toContain(2);
  });
  test("journey sleeps outside the changed lines, in strings, and in unit scripts stay unflagged", () => {
    expect(rules("scripts/app-e2e.mjs", "await sleep(1000);\nawait untilReady();", [2])).not.toContain(2);
    expect(rules("scripts/app-e2e.mjs", 'const inner = "while [ ! -e go ]; do sleep 0.05; done";')).not.toContain(2);
    expect(rules("scripts/deploy-check.mjs", "await sleep(1000);")).not.toContain(2);
    expect(rules("test/e2e/tier4-journeys.e2e.test.ts", "await new Promise(r => setTimeout(r, 50));")).toEqual([2]);
  });
});

describe("rule 9 schema version collision guard and open-branch claims", () => {
  test("schemaVersionOf, migrationRegistrations, and migrationStepDefinitions read only unambiguous top-level code", () => {
    expect(schemaVersionOf("export const SCHEMA_VERSION = 199;")).toBe(199);
    expect(schemaVersionOf('// export const SCHEMA_VERSION = 999;\nconst s = "export const SCHEMA_VERSION = 888;";\nexport const SCHEMA_VERSION = 200;')).toBe(200);
    expect(schemaVersionOf("export const SCHEMA_VERSION = 199 + 1;")).toBeNull();
    expect(schemaVersionOf("export const SCHEMA_VERSION = BASE;")).toBeNull();
    expect(schemaVersionOf("export const SCHEMA_VERSION = 199;\nexport const SCHEMA_VERSION = 200;")).toBeNull();
    expect(schemaVersionOf("const SCHEMA_VERSION = 199;")).toBeNull();
    expect(schemaVersionOf("")).toBeNull();

    const sample = [
      '// import { V190_STEPS } from "./commented.js";',
      'const s = \'import { V191_STEPS } from "./string.js";\';',
      'import type { V192_STEPS } from "./type-only.js";',
      'import { type V193_STEPS, adoptFoo, V199_STEPS } from "./fast-owner-schema.js";',
      'import { V200_STEPS as WAIT_STEPS, OTHER as V201_STEPS } from \'./wait-on-parent-schema.js\';',
      'function nested() { import { V202_STEPS } from "./nested.js"; }',
    ].join("\n");
    expect(migrationRegistrations(sample)).toEqual([
      { version: 199, module: "./fast-owner-schema.js", line: 4 },
      { version: 200, module: "./wait-on-parent-schema.js", line: 5 },
    ]);
    expect(migrationRegistrations('import { V200_STEPS from "./broken.js";')).toEqual([]);
    expect(migrationRegistrations("")).toEqual([]);

    const stepSample = [
      '// export const V190_STEPS = Object.freeze(["commented"] as const);',
      'const s = \'export const V191_STEPS = ["string"];\';',
      'export const V199_STEPS = Object.freeze(["fast-owner"] as const);',
      "export const V200_STEPS = [\n  'usage-fixes',\n  \"extra-step\",\n] as const;",
      'export const V201_STEPS: readonly string[] = ["plain"];',
      'function nested() { export const V202_STEPS = ["nested"]; }',
    ].join("\n");
    expect(migrationStepDefinitions(stepSample)).toEqual([
      { version: 199, steps: ["fast-owner"], line: 3 },
      { version: 200, steps: ["usage-fixes", "extra-step"], line: 4 },
      { version: 201, steps: ["plain"], line: 8 },
    ]);
    // Non-literal elements keep the definition and get opaque, source-text keys instead of dropping it.
    expect(migrationStepDefinitions('export const V200_STEPS = [...OLD, "extra"];')).toEqual([
      { version: 200, steps: ["\0expr:. . . OLD", "extra"], line: 1 },
    ]);
    expect(migrationStepDefinitions("export const V200_STEPS = Object.freeze([STEP_NAME] as const);")).toEqual([
      { version: 200, steps: ["\0expr:STEP_NAME"], line: 1 },
    ]);
    // Nested delimiters stay inside one element and a trailing comma adds no element.
    expect(migrationStepDefinitions("export const V200_STEPS = [f(a, [b, c]), { x: 1 }, A.B,];")).toEqual([
      { version: 200, steps: ["\0expr:f ( a , [ b , c ] )", "\0expr:{ x : 1 }", "\0expr:A . B"], line: 1 },
    ]);
    // A hole skips only that definition; later definitions are still read.
    expect(migrationStepDefinitions('export const V200_STEPS = ["a",, "b"];\nexport const V201_STEPS = ["c"];')).toEqual([
      { version: 201, steps: ["c"], line: 2 },
    ]);
    expect(migrationStepDefinitions('export const V200_STEPS = Object.freeze(["a"]).concat(["b"]);')).toEqual([]);
    expect(migrationStepDefinitions('export const V200_STEPS = ["unclosed')).toEqual([]);
    expect(migrationStepDefinitions("")).toEqual([]);
  });

  const oldMain = "1".repeat(40);
  const branchA = "2".repeat(40);
  const branchB = "3".repeat(40);
  const newMain = "4".repeat(40);
  const branchB201 = "5".repeat(40);
  const mainMissingStore = "6".repeat(40);
  const mainUnparseable = "7".repeat(40);
  const branchBRebased = "8".repeat(40);
  const branchBRebasedAliased = "9".repeat(40);
  const branchBUnrebased201 = "a".repeat(40);
  const branchExtraV200Steps = "b".repeat(40);
  const branchExtraV200StepsMultiline = "c".repeat(40);
  const branchUntouchedV200Steps = "d".repeat(40);

  const mainV200Store = 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./usage-fixes-schema.js";\nexport const SCHEMA_VERSION = 200;\n';
  const mainV200UsageSchema = 'export const V200_STEPS = Object.freeze(["usage-fixes"] as const);\n';
  const mainV200UsageMultiline = 'export const V200_STEPS = Object.freeze([\n  "usage-fixes",\n] as const);\n';
  const newMainMultiline = "e".repeat(40);

  const repoBlobs: Record<string, Record<string, string>> = {
    [oldMain]: {
      "src/store.ts": 'import { V199_STEPS } from "./fast-owner-schema.js";\nexport const SCHEMA_VERSION = 199;\n',
    },
    [branchA]: {
      "src/store.ts": mainV200Store,
      "src/usage-fixes-schema.ts": mainV200UsageSchema,
    },
    [branchB]: {
      "src/store.ts": 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 200;\n',
    },
    [newMain]: {
      "src/store.ts": mainV200Store,
      "src/usage-fixes-schema.ts": mainV200UsageSchema,
    },
    [newMainMultiline]: {
      "src/store.ts": mainV200Store,
      "src/usage-fixes-schema.ts": mainV200UsageMultiline,
    },
    [branchBRebased]: {
      "src/store.ts": 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 200;\n',
      "src/usage-fixes-schema.ts": mainV200UsageSchema,
    },
    [branchBRebasedAliased]: {
      "src/store.ts": 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./usage-fixes-schema.js";\nimport { V200_STEPS as WAIT_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 200;\n',
      "src/usage-fixes-schema.ts": mainV200UsageSchema,
    },
    [branchB201]: {
      "src/store.ts": 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./usage-fixes-schema.js";\nimport { V201_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 201;\n',
      "src/usage-fixes-schema.ts": mainV200UsageSchema,
    },
    [branchBUnrebased201]: {
      "src/store.ts": 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V201_STEPS } from "./wait-on-parent-schema.js";\nexport const SCHEMA_VERSION = 201;\n',
      "src/wait-on-parent-schema.ts": 'export const V201_STEPS = Object.freeze(["wait-on-parent"] as const);\n',
    },
    [branchExtraV200Steps]: {
      "src/store.ts": mainV200Store,
      "src/usage-fixes-schema.ts": 'export const V200_STEPS = Object.freeze(["usage-fixes", "extra-step"] as const);\n',
    },
    [branchExtraV200StepsMultiline]: {
      "src/store.ts": mainV200Store,
      "src/usage-fixes-schema.ts": 'export const V200_STEPS = Object.freeze([\n  "usage-fixes",\n  "extra-step",\n] as const);\n',
    },
    [branchUntouchedV200Steps]: {
      "src/store.ts": mainV200Store,
      "src/usage-fixes-schema.ts": '// note\nexport const V200_STEPS = Object.freeze(["usage-fixes"] as const);\n',
    },
    [mainMissingStore]: {},
    [mainUnparseable]: {
      "src/store.ts": "export const SCHEMA_VERSION = NEXT_VERSION;\n",
    },
  };

  const mergeBaseByHead: Record<string, string> = {
    [branchBRebased]: newMain,
    [branchBRebasedAliased]: newMain,
    [branchB201]: newMain,
    [branchExtraV200Steps]: newMain,
    [branchExtraV200StepsMultiline]: newMainMultiline,
    [branchUntouchedV200Steps]: newMain,
  };

  const unifiedZeroDiff = (fromText: string, headText: string): string => {
    const oldLines = new Set(fromText.split("\n").filter(Boolean));
    const hunks = headText.split("\n").flatMap((line, at) => (line !== "" && !oldLines.has(line) ? [`@@ -1,0 +${at + 1},1 @@`, `+${line}`] : []));
    return hunks.length ? `${hunks.join("\n")}\n` : "";
  };

  const makeFakeGit = (read: string[] = []) => ({
    git(args: string[]) {
      if (args[0] === "merge-base") return `${args[1] === args[2] ? args[1] : mergeBaseByHead[args[2]!] ?? oldMain}\n`;
      if (args[0] === "ls-tree") return listed(args.at(-1)!, Object.keys(repoBlobs[args.at(-1)!] ?? {}));
      if (args[0] === "log") return "Add migration\0";
      const from = args.at(-3)!, head = args.at(-2)!, files = Object.entries(repoBlobs[head] ?? {}), had = (path: string) => Object.hasOwn(repoBlobs[from] ?? {}, path);
      if (args.includes("--name-status")) return files.filter(([path, text]) => repoBlobs[from]?.[path] !== text).map(([path]) => `${had(path) ? "M" : "A"}\0${path}\0`).join("");
      if (args.includes("--unified=0")) return files.map(([path, text]) =>
        `diff --git a/${path} b/${path}\nindex ${had(path) ? idOf(from, path) : "0".repeat(40)}..${idOf(head, path)}\n${unifiedZeroDiff(repoBlobs[from]?.[path] ?? "", text)}`).join("");
      throw new Error(`unexpected git read: ${JSON.stringify(args)}`);
    },
    objects: objects((rev, path) => { read.push(`${rev}:${path}`); return repoBlobs[rev]![path]!; }),
  });

  test("two fake branches colliding on v200: non-rebased and rebased B fail after A merges to main, A and renumbered B pass", () => {
    const showCalls: string[] = [];
    const fakeGit = makeFakeGit(showCalls);

    // After A merges, main is at v200; B (still v200, branched from oldMain v199) fails rule 9.
    showCalls.length = 0;
    const bVsNewMain = checkFiles(readGuardInput("/fake", newMain, branchB, false, fakeGit));
    expect(bVsNewMain.ok).toBe(false);
    const rule9 = bVsNewMain.findings.filter((one: { rule: number }) => one.rule === 9);
    expect(rule9).toHaveLength(1);
    expect(rule9[0]!.line).toBe(2);
    expect(rule9[0]!.message).toContain("v200 is already used on main (v200); take v201");
    expect(showCalls.filter(spec => spec === `${newMain}:src/store.ts`)).toHaveLength(1);

    // Branch B rebased onto newMain (merge base = newMain) but still registering V200_STEPS fails rule 9.
    showCalls.length = 0;
    const rebased = checkFiles(readGuardInput("/fake", newMain, branchBRebased, false, fakeGit));
    expect(rebased.ok).toBe(false);
    const rebasedRule9 = rebased.findings.filter((one: { rule: number }) => one.rule === 9);
    expect(rebasedRule9).toHaveLength(1);
    expect(rebasedRule9[0]!.line).toBe(2);
    expect(rebasedRule9[0]!.message).toContain("v200 is already used on main (v200); take v201");
    expect(showCalls.filter(spec => spec === `${newMain}:src/store.ts`)).toHaveLength(1);

    // Same rebase with main's import kept and B's aliased (V200_STEPS as WAIT_STEPS) also fails rule 9.
    const rebasedAliased = checkFiles(readGuardInput("/fake", newMain, branchBRebasedAliased, false, fakeGit));
    expect(rebasedAliased.ok).toBe(false);
    const aliasedRule9 = rebasedAliased.findings.filter((one: { rule: number }) => one.rule === 9);
    expect(aliasedRule9).toHaveLength(1);
    expect(aliasedRule9[0]!.line).toBe(3);
    expect(aliasedRule9[0]!.message).toContain("v200 is already used on main (v200); take v201");

    // Branch B rebased onto new main (v200) and renumbered to V201_STEPS / v201 passes.
    expect(checkFiles(readGuardInput("/fake", newMain, branchB201, false, fakeGit)).findings).toEqual([]);

    // Branch A checked against old main (v199) passes.
    expect(checkFiles(readGuardInput("/fake", oldMain, branchA, false, fakeGit)).findings).toEqual([]);

    // Main's own commit (head == base) passes, including in --all inventory mode.
    expect(checkFiles(readGuardInput("/fake", newMain, newMain, false, fakeGit)).findings).toEqual([]);
    expect(checkFiles(readGuardInput("/fake", newMain, newMain, true, fakeGit)).findings).toEqual([]);

    // Missing or unparseable main src/store.ts stays silent (no rule-9 finding).
    expect(checkFiles(readGuardInput("/fake", mainMissingStore, branchB, false, fakeGit)).findings).toEqual([]);
    expect(checkFiles(readGuardInput("/fake", mainUnparseable, branchB, false, fakeGit)).findings).toEqual([]);
  });

  test("rule 9 allows a non-rebased branch forked at v199 whose only new registration is V201_STEPS after main reaches v200", () => {
    const verdict = checkFiles(readGuardInput("/fake", newMain, branchBUnrebased201, false, makeFakeGit()));
    expect(verdict.ok).toBe(true);
    expect(verdict.findings).toEqual([]);
  });

  test("rule 9 rejects a branch that adds new steps under V200_STEPS while main is at v200 and names v201", () => {
    const showCalls: string[] = [];
    const fakeGit = makeFakeGit(showCalls);

    const verdict = checkFiles(readGuardInput("/fake", newMain, branchExtraV200Steps, false, fakeGit));
    expect(verdict.ok).toBe(false);
    const rule9 = verdict.findings.filter((one: { rule: number }) => one.rule === 9);
    expect(rule9).toHaveLength(1);
    expect(rule9[0]).toMatchObject({ path: "src/usage-fixes-schema.ts", line: 1, severity: "error" });
    expect(rule9[0]!.message).toContain("v200 is already used on main (v200); take v201");
    expect(showCalls.filter(spec => spec === `${newMain}:src/store.ts`)).toHaveLength(1);
    expect(showCalls.filter(spec => spec === `${newMain}:src/usage-fixes-schema.ts`)).toHaveLength(1);

    // Multiline append where only the new step line is added in the diff still emits rule 9 on that line.
    const multiline = checkFiles(readGuardInput("/fake", newMainMultiline, branchExtraV200StepsMultiline, false, makeFakeGit()));
    expect(multiline.ok).toBe(false);
    expect(multiline.findings).toHaveLength(1);
    expect(multiline.findings[0]).toMatchObject({ rule: 9, path: "src/usage-fixes-schema.ts", line: 3 });
    expect(multiline.findings[0]!.message).toContain("v200 is already used on main (v200); take v201");

    // Touching the same schema module without adding a step stays silent.
    expect(checkFiles(readGuardInput("/fake", newMain, branchUntouchedV200Steps, false, makeFakeGit())).findings).toEqual([]);
  });

  test("rule 9 judges non-literal steps (constants, spreads) a branch adds under V200_STEPS while main is at v200", () => {
    const path = "src/usage-fixes-schema.ts";
    const main = 'const STEP_A = "usage-fixes";\nexport const V200_STEPS = Object.freeze([STEP_A] as const);\n';
    const mainFiles = { [path]: main };
    const run = (after: string, before = main) => check(file(path, after, before), [], false, 200, null, mainFiles);

    const constant = run('const STEP_A = "usage-fixes";\nexport const V200_STEPS = Object.freeze([\n  STEP_A,\n  STEP_X,\n] as const);\n');
    expect(constant.ok).toBe(false);
    expect(constant.findings).toHaveLength(1);
    expect(constant.findings[0]).toMatchObject({ rule: 9, path, line: 4, severity: "error" });
    expect(constant.findings[0]!.message).toContain("v200 is already used on main (v200); take v201");

    const spread = run('const STEP_A = "usage-fixes";\nexport const V200_STEPS = Object.freeze([STEP_A, ...EXTRA] as const);\n');
    expect(spread.ok).toBe(false);
    expect(spread.findings.filter((one: { rule: number }) => one.rule === 9)).toHaveLength(1);
    expect(spread.findings[0]!.message).toContain("take v201");

    // The same non-literal elements already on main, or in the before version, stay silent.
    const withExtra = 'const STEP_A = "usage-fixes";\nexport const V200_STEPS = Object.freeze([STEP_A, STEP_X, ...EXTRA] as const);\n';
    expect(check(file(path, withExtra + "// note\n", main), [], false, 200, null, { [path]: withExtra }).findings).toEqual([]);
    expect(run(withExtra + "// note\n", withExtra).findings).toEqual([]);
    expect(run(main + "// note\n").findings).toEqual([]);
  });

  test("rule 9 reports a version range for multi-migration branches and stays silent when main moved lower", () => {
    const beforeV199 = 'import { V199_STEPS } from "./fast-owner-schema.js";\nexport const SCHEMA_VERSION = 199;\n';
    const twoAdded = 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./b.js";\nimport { V201_STEPS } from "./c.js";\nexport const SCHEMA_VERSION = 201;\n';

    const multi = check(file("src/store.ts", twoAdded, beforeV199), [], false, 201);
    expect(multi.ok).toBe(false);
    expect(multi.findings[0]!.message).toContain("v200 is already used on main (v201)");
    expect(multi.findings[0]!.message).toContain("take v202..v203");

    // Partial overlap: branch adds v200 and v201 from v199 while main shipped v200.
    const partialOverlap = check(file("src/store.ts", twoAdded, beforeV199), [], false, 200);
    expect(partialOverlap.ok).toBe(false);
    expect(partialOverlap.findings[0]!.message).toContain("v200 is already used on main (v200)");
    expect(partialOverlap.findings[0]!.message).toContain("take v201..v202");

    // Multiple colliding registrations on one line report a range and do not duplicate findings on that line.
    const mainAt201 = 'import { V200_STEPS } from "./a.js";\nimport { V201_STEPS } from "./b.js";\nexport const SCHEMA_VERSION = 201;\n';
    const rebasedMulti = check(
      file("src/store.ts", 'import { V200_STEPS, V201_STEPS } from "./c.js";\nexport const SCHEMA_VERSION = 201;\n', mainAt201),
      [], false, null, mainAt201,
    );
    expect(rebasedMulti.ok).toBe(false);
    expect(rebasedMulti.findings).toHaveLength(1);
    expect(rebasedMulti.findings[0]!.line).toBe(1);
    expect(rebasedMulti.findings[0]!.message).toContain("v200 is already used on main (v201); take v202..v203");

    const revertedMain = check(
      file("src/store.ts", 'import { V199_STEPS } from "./fast-owner-schema.js";\nimport { V200_STEPS } from "./b.js";\nexport const SCHEMA_VERSION = 200;\n', beforeV199),
      [], false, 198,
    );
    expect(revertedMain.findings).toEqual([]);
  });

  test("schema-claims pure logic names main v199, claims v200 by branches A and B, and says take v201", () => {
    const diff200 = "@@ -1 +1 @@\n-export const SCHEMA_VERSION = 199;\n+export const SCHEMA_VERSION = 200;\n";
    const result = collectSchemaClaims(199, [
      { name: "branch-b", after: "export const SCHEMA_VERSION = 200;\n", diff: diff200 },
      { name: "branch-a", after: "export const SCHEMA_VERSION = 200;\n", diff: diff200 },
      // Untouched SCHEMA_VERSION line or older version must not be claimed.
      { name: "unrelated", after: "export const SCHEMA_VERSION = 200;\n// note\n", diff: "@@ -2,0 +2 @@\n+// note\n" },
      { name: "stale", after: "export const SCHEMA_VERSION = 198;\n", diff: "@@ -1 +1 @@\n-export const SCHEMA_VERSION = 197;\n+export const SCHEMA_VERSION = 198;\n" },
    ]);
    expect(result).toEqual({
      mainVersion: 199,
      claims: [{ version: 200, branches: ["branch-a", "branch-b"] }],
      nextFree: 201,
    });
    const line = formatSchemaClaims(result);
    expect(line).toBe('main is at v199; open branches claim v200 ("branch-a", "branch-b"); take v201');
    expect(formatSchemaClaims(collectSchemaClaims(199, []))).toBe("main is at v199; no open branches claim a newer version; take v200");
    // Untrusted branch names are JSON-quoted so quotes/newlines cannot break the one-line format.
    const quoted = formatSchemaClaims(collectSchemaClaims(199, [{ name: 'feat/"weird"\n::error::x', after: "export const SCHEMA_VERSION = 200;\n", diff: diff200 }]));
    expect(quoted).toBe('main is at v199; open branches claim v200 ("feat/\\"weird\\"\\n::error::x"); take v201');
    expect(quoted).not.toContain("\n");
  });

  test("readSchemaClaims reads main and open local/origin branches through the injected git boundary", () => {
    const mainSha = "1".repeat(40), shaA = "2".repeat(40), shaB = "3".repeat(40), shaOld = "4".repeat(40);
    const git = (args: string[]) => {
      if (args[0] === "rev-parse") return `${mainSha}\n`;
      if (args.includes("ls-tree")) return "src/store.ts\0";
      if (args[0] === "for-each-ref") {
        return [
          `refs/heads/branch-a\t${shaA}`,
          `refs/remotes/origin/branch-a\t${shaA}`,
          `refs/remotes/origin/branch-b\t${shaB}`,
          `refs/remotes/origin/HEAD\t${mainSha}`,
          `refs/heads/old-branch\t${shaOld}`,
        ].join("\n") + "\n";
      }
      if (args[0] === "grep") {
        return [
          `${shaA}:src/store.ts:export const SCHEMA_VERSION = 200;`,
          `${shaB}:src/store.ts:export const SCHEMA_VERSION = 200;`,
          `${shaOld}:src/store.ts:export const SCHEMA_VERSION = 195;`,
        ].join("\n") + "\n";
      }
      if (args.includes("--unified=0")) return "@@ -1 +1 @@\n-export const SCHEMA_VERSION = 199;\n+export const SCHEMA_VERSION = 200;\n";
      if (args[0] === "show") {
        if (args.at(-1) === `${mainSha}:src/store.ts`) return "export const SCHEMA_VERSION = 199;\n";
        return "export const SCHEMA_VERSION = 200;\n";
      }
      throw new Error(`unexpected git read: ${JSON.stringify(args)}`);
    };
    const result = readSchemaClaims("/fake", "main", git);
    expect(result).toEqual({
      mainVersion: 199,
      claims: [{ version: 200, branches: ["branch-a", "origin/branch-b"] }],
      nextFree: 201,
    });
    expect(formatSchemaClaims(result)).toBe('main is at v199; open branches claim v200 ("branch-a", "origin/branch-b"); take v201');
  });

  test("readSchemaClaims never drops a branch batch: a failed grep checks every branch, and unreadable branches are named", () => {
    const mainSha = "1".repeat(40), sha201 = "2".repeat(40), shaPlain = "3".repeat(40), shaDeleted = "4".repeat(40), shaBroken = "5".repeat(40);
    const diff201 = "@@ -1 +1 @@\n-export const SCHEMA_VERSION = 200;\n+export const SCHEMA_VERSION = 201;\n";
    const makeGit = (brokenStep: "diff" | "show") => (args: string[]) => {
      if (args[0] === "rev-parse") return `${mainSha}\n`;
      if (args.includes("ls-tree")) return "src/store.ts\0";
      if (args[0] === "for-each-ref") {
        return [
          `refs/heads/claims-201\t${sha201}`,
          `refs/heads/plain\t${shaPlain}`,
          `refs/heads/drops-store\t${shaDeleted}`,
          `refs/remotes/origin/broken\t${shaBroken}`,
        ].join("\n") + "\n";
      }
      // The scan of the whole batch times out.
      if (args[0] === "grep") throw new Error("git grep failed: timed out");
      if (args.includes("--unified=0")) {
        const range = args.find(one => one.includes("..."));
        if (range === `${mainSha}...${sha201}`) return diff201;
        if (range === `${mainSha}...${shaPlain}`) return "";
        if (range === `${mainSha}...${shaDeleted}`) return "diff --git a/src/store.ts b/src/store.ts\ndeleted file mode 100644\n--- a/src/store.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const SCHEMA_VERSION = 200;\n";
        if (range === `${mainSha}...${shaBroken}`) {
          if (brokenStep === "diff") throw new Error("git diff failed: bad object");
          return diff201;
        }
      }
      if (args[0] === "show") {
        const spec = args.at(-1);
        if (spec === `${mainSha}:src/store.ts`) return "export const SCHEMA_VERSION = 200;\n";
        if (spec === `${sha201}:src/store.ts`) return "export const SCHEMA_VERSION = 201;\n";
        if (spec === `${shaBroken}:src/store.ts`) throw new Error("git show failed: cannot read object");
      }
      throw new Error(`unexpected git read: ${JSON.stringify(args)}`);
    };
    for (const step of ["diff", "show"] as const) {
      const result = readSchemaClaims("/fake", "main", makeGit(step));
      expect(result).toEqual({
        mainVersion: 200,
        claims: [{ version: 201, branches: ["claims-201"] }],
        nextFree: 202,
        unreadable: ["origin/broken"],
      });
      expect(formatSchemaClaims(result)).toBe('main is at v200; open branches claim v201 ("claims-201"); take v202; warning: could not read branch "origin/broken", so v202 may already be claimed');
    }
    expect(formatSchemaClaims(collectSchemaClaims(200, [], ["b\n", "a", "a"]))).toBe('main is at v200; no open branches claim a newer version; take v201; warning: could not read branches "a", "b\\n", so v201 may already be claimed');
  });

  test("readSchemaClaims defaults to origin/main when present (falling back to main) so stale local main does not misreport merged claims", () => {
    const localMainSha = "1".repeat(40), originMainSha = "2".repeat(40), mergedSha = "3".repeat(40);
    const makeGit = (hasOriginMain: boolean) => (args: string[]) => {
      if (args[0] === "rev-parse") {
        const ref = args.at(-1);
        if (ref === "origin/main^{commit}") {
          if (!hasOriginMain) throw new Error("fatal: Needed a single revision");
          return `${originMainSha}\n`;
        }
        if (ref === "main^{commit}") return `${localMainSha}\n`;
      }
      if (args.includes("ls-tree")) return "src/store.ts\0";
      if (args[0] === "for-each-ref") {
        const noMerged = args.find(one => one.startsWith("--no-merged="));
        // Merged v200 branch is only unmerged relative to stale local main, not origin/main.
        if (noMerged === `--no-merged=${originMainSha}`) return "";
        if (noMerged === `--no-merged=${localMainSha}`) {
          return `refs/remotes/origin/merged-v200\t${mergedSha}\n`;
        }
      }
      if (args[0] === "grep") return `${mergedSha}:src/store.ts:export const SCHEMA_VERSION = 200;\n`;
      if (args.includes("--unified=0")) return "@@ -1 +1 @@\n-export const SCHEMA_VERSION = 199;\n+export const SCHEMA_VERSION = 200;\n";
      if (args[0] === "show") {
        if (args.at(-1) === `${localMainSha}:src/store.ts`) return "export const SCHEMA_VERSION = 199;\n";
        return "export const SCHEMA_VERSION = 200;\n";
      }
      throw new Error(`unexpected git read: ${JSON.stringify(args)}`);
    };

    const withOrigin = readSchemaClaims("/fake", undefined, makeGit(true));
    expect(withOrigin).toEqual({ mainVersion: 200, claims: [], nextFree: 201 });
    expect(formatSchemaClaims(withOrigin)).toBe("main is at v200; no open branches claim a newer version; take v201");

    const withoutOrigin = readSchemaClaims("/fake", undefined, makeGit(false));
    expect(withoutOrigin).toEqual({
      mainVersion: 199,
      claims: [{ version: 200, branches: ["origin/merged-v200"] }],
      nextFree: 201,
    });
  });
});

describe("rule 12: synchronous subprocesses inside SQLite write transactions", () => {
  const hits = (after: string, added?: number[]) => checkFiles({
    files: [{ path: "src/example.ts", before: "", after, added: new Set(added ?? after.split("\n").map((_, at) => at + 1)) }],
  }).findings.filter((one: { rule: number }) => one.rule === 12);

  test("flags execFileSync, spawnSync, execSync, import aliases, same-file wrappers and sync git helpers inside BEGIN IMMEDIATE and transact callbacks", () => {
    expect(hits('db.exec("BEGIN IMMEDIATE");\ntry {\n  execFileSync("git", ["fetch"]);\n  db.exec("COMMIT");\n} catch (e) { db.exec("ROLLBACK"); }')).toHaveLength(1);
    expect(hits('store.transact(() => {\n  spawnSync("git", ["status"]);\n});')).toHaveLength(1);
    expect(hits('transactRoadmap(store, () => {\n  execSync("ls");\n  return { ok: true };\n});')).toHaveLength(1);
    expect(hits('import { execFileSync as run } from "node:child_process";\nstore.savepoint(() => { run("git"); });')).toHaveLength(1);
    expect(hits('function gitFetch() { return execFileSync("git", ["fetch"]); }\nstore.transact(() => {\n  gitFetch();\n});')).toHaveLength(1);
    expect(hits('import { runTrustedCloneGit } from "./git-workspace.js";\ndb.exec("BEGIN IMMEDIATE");\ntry {\n  runTrustedCloneGit(b, ["fetch"]);\n  db.exec("COMMIT");\n} catch (e) {}')).toHaveLength(1);
    expect(hits('const write = () => { execFileSync("git"); };\nstore.transact(write);')).toHaveLength(1);
    expect(hits('store.transact(() => {\n  spawnSync("git");\n});')[0]!.message).toContain("move synchronous subprocess or git I/O out of the SQLite write transaction");
  });

  test("leaves subprocesses after COMMIT, asynchronous spawns, and names inside strings alone", () => {
    expect(hits('db.exec("BEGIN IMMEDIATE");\nwrite();\ndb.exec("COMMIT");\nexecFileSync("git", ["fetch"]);')).toHaveLength(0);
    expect(hits('store.transact(() => {\n  spawn("git", ["status"]);\n  execFile("git", []);\n});')).toHaveLength(0);
    expect(hits('store.transact(() => { log("execFileSync("); });')).toHaveLength(0);
    expect(hits('execFileSync("git", ["fetch"]);\nstore.transact(() => { write(); });')).toHaveLength(0);
  });

  test("judges only the diff: an old subprocess in an old transaction stays silent until the call or the transaction's opening is added", () => {
    const text = 'db.exec("BEGIN IMMEDIATE");\nexecFileSync("git");\ndb.exec("COMMIT");\nconst later = 1;';
    expect(hits(text, [4])).toHaveLength(0);
    expect(hits(text, [2])).toHaveLength(1);
    // Wrapping an existing call in a new transaction is caught at the added BEGIN.
    expect(hits(text, [1]).map((one: { line: number }) => one.line)).toEqual([1]);
  });
});

describe("rule 13: screenshots and check evidence committed to the branch", () => {
  test("an image added outside the product image folders fails; product images and non-images pass", () => {
    const verdict = checkFiles({ files: [], addedPaths: ["shots/result-phone.png", "evidence/run/after.PNG", "docs/result-desktop.jpg",
      "docs/media/ui/tasks-light.png", "test/fixtures/chat-attachments/progressive-clean.jpg", "ios/ToolrollCompanion/icon.png", "src/notes.md"] });
    expect(verdict.ok).toBe(false);
    expect(verdict.findings.map(one => [one.rule, one.path])).toEqual([[13, "shots/result-phone.png"], [13, "evidence/run/after.PNG"], [13, "docs/result-desktop.jpg"]]);
    expect(verdict.findings[0]?.message).toContain("evidence/ folder");
    expect(checkFiles({ files: [], addedPaths: ["shots/result-phone.png"], all: true }).findings[0]?.severity).toBe("report");
  });
});
