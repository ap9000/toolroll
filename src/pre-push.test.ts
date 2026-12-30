import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitIn, repoWith } from "../test/release-check-fixture.js";
import { changelogWith } from "./release-main.js";
import { expect, test } from "vitest";
import { designFiles } from "../scripts/design-tokens.mjs";
import { pullRequestJobs } from "../scripts/ready-checks.mjs";
import { startsFor } from "../scripts/ready.mjs";
import { designOutput, plan, rustErrors, sizeErrors, wireErrors } from "../scripts/pre-push.mjs";
import { changelog, compare, inspect, production } from "../scripts/review-lint.mjs";

const file = "src/example.ts";
const check = (source: string) => inspect(file, source);
const released = "## 1.2.3 — 2026-01-01\n### Fixed\n- Older entry\n";
const draft = "## Unreleased\n### Fixed\n";

test("the release history is valid and only new items use the new format", () => {
  const history = readFileSync("CHANGELOG.md", "utf8");
  expect(changelog(history)).toEqual([]);
  for (const text of [released, draft + released]) {
    const next = changelogWith(text, "1.2.4", "- **Faster reports.**", "2026-01-02");
    expect(changelog(next)).toEqual([]);
    expect(next.startsWith(draft)).toBe(text.startsWith(draft));
  }
  expect(changelog(draft + "- **New report.** Read CI results\n  in release tooling.\n" + released)).toEqual([]);
});

test.each([
  [released + draft, 4], [draft + draft, 3],
  [draft + released + "## 1.2.3 — later", 6], [draft + released + "### Fixed", 6],
  [draft + "### Other", 3], [draft + "- Missing title", 3], [draft + "- ** **", 3],
  [draft + "- **Title**\n  more\n  still more", 5],
  [draft + "- **CI speed.**", 3], [draft + "- **Release tooling update.**", 3],
] as const)("changelog rejects %s at the offending line", (text, line) => {
  expect(changelog(text)).toEqual([expect.stringMatching(new RegExp(`^CHANGELOG.md:${line} `))]);
});

test("review rules read executable tokens, including template substitutions", () => {
  const result = check([
    '// transact(async () => fetch()); Date.now(); db.prepare("SELECT * FROM t").all()',
    "/* new Date() */ const label = 'transact(() => exec()); Date.now()';",
    "const display = `new Date() ${Date.now()}`;",
    "const fake = '// wall-clock: allowed'; new Date();",
    "function time(clock: () => Date = () => new Date()) { return clock(); }",
    "const now = options.now ?? (() => Date.now());",
    "Date.now(); // wall-clock: system uptime",
    "new Date(timestamp);",
    "const measure = () => Date.now() - start;",
    "const now = () => Date.now();",
    "const clock = () => new Date();",
  ].join("\n"));
  expect(result).toEqual({ errors: [], clock: [3, 4, 9, 10, 11], reads: [] });
  expect(check("Date.now(); // wall-clock:   ").errors).toHaveLength(1);
});

test.each(["async () => 1", "async function write() {}", "() => { await run(); }",
  "tx => fetch(url)", "() => spawn(cmd)", "() => exec(cmd)", "() => cp.execFileSync(cmd)",
])("transact refuses %s", body => {
  expect(check(`import { exec } from "node:child_process"; store.transact<Result>(\n${body}\n);`).errors).toEqual([expect.stringContaining(file + ":2 ")]);
  expect(check(`store.transact(() => db.exec("UPDATE t SET value = 1")); const later = ${body};`).errors).toEqual([]);
});

test.each([
  'store.savepoint(() => fetch(url))',
  'store.transact(() => rows.map(() => execFileSync(cmd)))',
  'store.transact(() => rows.map(execFileSync))',
  'const { exec: run } = require("child_process"); store.transact(() => run(cmd))',
  'const save = () => 1; function f() { const save = () => fetch(url); store.savepoint(save); }',
  'function save() { spawn(cmd); } store.transact(save)',
  'store.savepoint(write); const write = async () => 1',
  'const run = () => fetch(url); store.transact(() => rows.forEach(run))',
  'import * as child from "node:child_process"; store.transact(() => child.exec(cmd))',
  'import { exec as run } from "child_process"; store.savepoint(() => run(cmd))',
])("the write lock covers synchronous callbacks in %s", source => {
  expect(check(source).errors).toHaveLength(1);
});

test("the transaction ends before deferred callbacks and outside calls", () => {
  expect(check('const pattern = /a/; transact(() => pattern.exec(text));').errors).toEqual([]);
  expect(check('function exec() { return 0; } transact(() => exec())').errors).toEqual([]);
  expect(check('const save = () => fetch(url); function f() { const save = () => 1; store.savepoint(save); }').errors).toEqual([]);
  expect(check('store.savepoint(() => queueMicrotask(() => fetch(url)))').errors).toEqual([]);
  expect(check('transact(() => { const later = () => fetch(url); return later; }); await fetch(url);').errors).toEqual([]);
});

test("the SQL rule needs a literal SELECT with no bound, aggregate or possible key lookup", () => {
  const result = check([
    'db.prepare("SELECT * FROM task WHERE state = ?").all(state)',
    "db.prepare(`SELECT * FROM task /* LIMIT 1 */`).all()",
    'db.prepare("SELECT * FROM task LIMIT ?").all(n)',
    'db.prepare("SELECT COUNT(*) FROM task").all()',
    'db.prepare("SELECT * FROM task WHERE id = ?").all(id)',
    'db.prepare("SELECT * FROM task WHERE id IN (SELECT value FROM json_each(?))").all(ids)',
    'db.prepare("SELECT * FROM task").get()',
    'db.prepare(`SELECT * FROM task ${bounds}`).all()',
    'db.prepare("UPDATE task SET done = 1").all()',
    'db.prepare("SELECT name FROM pragma_table_info(?)").all(table)',
    'db.prepare(\n  "SELECT * FROM task",\n).all()',
  ].join(";\n"));
  expect(result.reads).toEqual([1, 2, 12]);
});

test.each(["clock", "reads"] as const)("the %s allowance belongs to one file and only comes down", rule => {
  const sample = rule === "clock" ? "Date.now();" : 'db.prepare("SELECT * FROM task").all();';
  const baseline = { clock: {}, reads: {}, [rule]: { [file]: 1 } };
  const verdict = (source: string, path = file) => compare(new Map([[path, check(source)]]), baseline);
  expect(verdict(sample)).toEqual({ errors: [], notes: [] });
  expect(verdict(sample + "\n" + sample).errors).toEqual([expect.stringContaining(file + ":2 ")]);
  expect(verdict(sample, "src/new.ts").errors).toHaveLength(1);
  expect(verdict("")).toMatchObject({ errors: [], notes: [expect.stringContaining(file)] });
  expect(compare(new Map(), baseline).notes).toHaveLength(1);
});

test("only relevant changes schedule expensive checks", () => {
  expect(plan(["docs/a.md"])).toEqual({ rust: false, wire: false, review: false, changelog: false, journeys: false });
  expect(plan(["tui/Cargo.toml", "CHANGELOG.md"])).toMatchObject({ rust: true, changelog: true, wire: false });
  const jobs = pullRequestJobs(join(import.meta.dirname, ".."));
  for (const path of ["tui/Cargo.lock", "test/fixtures/engine-api/model.json", "src/contracts/engine-api.ts", ".github/workflows/rust.yml", "other.rs", "Cargo.toml", "test/fixtures/other.json"]) {
    expect(plan([path]).rust, path).toBe(startsFor(jobs, "rust.yml", [path]));
  }
  expect(plan(["src/browser/ui/chat.tsx"])).toMatchObject({ wire: true, review: false });
  for (const path of ["src/store.ts", "src/server/a.ts", "src/work-index.ts", "src/workspace-projection.ts", "src/chat-v2/timeline.ts"]) {
    expect(plan([path])).toMatchObject({ wire: true, review: true });
  }
  // A screen, its journeys, or the server's words can each take a word away from an iPhone journey.
  for (const path of ["ios/ToolrollCompanion/ForYou.swift", "ios/ToolrollCompanionUITests/CompanionJourneyUITests.swift", "src/labels.ts"]) expect(plan([path])).toMatchObject({ journeys: true });
  for (const path of ["mac/Sources/ToolrollApp/A.swift", "src/a.test.ts", "tui/Cargo.toml"]) expect(plan([path])).toMatchObject({ journeys: false });
  for (const path of ["x.test.ts", "fixtures/x.ts", "agent-thread/_test-kit.ts", "session-view.test-kit.ts", "browser/x.ts"]) {
    expect(production("src/" + path)).toBe(false);
  }
});

test("external failures name the source or the budget row", () => {
  expect(rustErrors("Diff in src/main.rs:17:\n")).toEqual([expect.stringContaining("tui/src/main.rs:17 ")]);
  expect(wireErrors('+   "owner · Chat · heaviest thread, newest page | bytes: 12248 over 1",'))
    .toEqual([expect.stringMatching(/^test\/perf\/chat-timeline-ceilings\.json:\d+ /)]);
  expect(sizeErrors(`one\nOver budget:\n  Settings: models: 400000 bytes on the critical path, over its 389523\n  Flows (h1): 2 hydration mismatches (React drew part of the page again)\nRaising a ceiling is deliberate.`)).toEqual([
    expect.stringMatching(/^test\/perf\/speed-ceilings\.json:\d\d Settings: models: 400000 bytes on the critical path, over its 389523\. Load less before the page is ready\.$/),
    expect.stringMatching(/^test\/perf\/speed-ceilings\.json:\d\d Flows \(h1\): 2 hydration mismatches \(React drew part of the page again\)\.$/),
  ]);
});

test("a missing formatter fails the local command when Rust changed", () => {
  const repo = mkdtempSync(join(tmpdir(), "toolroll-pre-push-"));
  try {
    const base = repoWith(repo, { "tui/Cargo.toml": "[workspace]\n" }, { "tui/src/main.rs": "fn main() {}" });
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/pre-push.mjs"), "--base", base], { cwd: repo, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cargo");
  } finally { rmSync(repo, { recursive: true }); }
});

test("the full review command rejects a branch that pays for a new call in its own baseline", () => {
  const repo = mkdtempSync(join(tmpdir(), "toolroll-review-"));
  try {
    const base = repoWith(repo, {
      "scripts/review-baseline.json": '{"clock":{},"reads":{}}', "CHANGELOG.md": released,
    }, { "scripts/review-baseline.json": '{"clock":{"src/example.ts":1},"reads":{}}', [file]: "Date.now();" });
    gitIn(repo, "update-ref", "refs/remotes/origin/main", base);
    const run = () => spawnSync(process.execPath, [join(import.meta.dirname, "../scripts/review-lint.mjs")], { cwd: repo, encoding: "utf8" });
    const failed = run();
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain("src/example.ts:1");
    gitIn(repo, "commit", "--allow-empty", "-qm", "Disclose\n\nGate-change: scripts/review-baseline.json — disclose fixture");
    expect(run().status).toBe(0);
  } finally { rmSync(repo, { recursive: true }); }
});

test("every file the design generator writes is copied from the pushed commit", () => {
  expect(Object.keys(designFiles()).filter(path => !path.startsWith("src/") && !designOutput(path))).toEqual([]);
});
