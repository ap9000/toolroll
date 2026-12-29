import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { plan, rustErrors, wireErrors } from "../scripts/pre-push.mjs";
import { changelog, compare, inspect, production } from "../scripts/review-lint.mjs";

const file = "src/example.ts";
const check = (source: string) => inspect(file, source);
const released = "## 1.2.3 — 2026-01-01\n### Fixed\n- Older entry\n";
const draft = "## Unreleased\n### Fixed\n";

test("the release history is valid and only new items use the new format", () => {
  expect(changelog(readFileSync("CHANGELOG.md", "utf8"))).toEqual([]);
  expect(changelog(draft + "- **New report.** Read CI results\n  in release tooling.\n" + released)).toEqual([]);
});

test.each([
  [released, 1], [released + draft, 4], [draft + draft, 3],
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
  ].join("\n"));
  expect(result).toEqual({ errors: [], clock: [3, 4, 9], reads: [] });
  expect(check("Date.now(); // wall-clock:   ").errors).toHaveLength(1);
});

test.each(["async () => 1", "async function write() {}", "() => { await run(); }",
  "tx => fetch(url)", "() => spawn(cmd)", "() => exec(cmd)", "() => cp.execFileSync(cmd)",
])("transact refuses %s", body => {
  expect(check(`store.transact<Result>(\n${body}\n);`).errors).toEqual([expect.stringContaining(file + ":2 ")]);
  expect(check(`store.transact(() => db.exec("UPDATE t SET value = 1")); const later = ${body};`).errors).toEqual([]);
});

test("the transaction ends before deferred callbacks and outside calls", () => {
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
  expect(plan(["docs/a.md"])).toEqual({ rust: false, wire: false, review: false, changelog: false });
  expect(plan(["tui/Cargo.toml", "CHANGELOG.md"])).toMatchObject({ rust: true, changelog: true, wire: false });
  expect(plan(["src/browser/ui/chat.tsx"])).toMatchObject({ wire: true, review: false });
  for (const path of ["src/store.ts", "src/server/a.ts", "src/work-index.ts", "src/workspace-projection.ts", "src/chat-v2/timeline.ts"]) {
    expect(plan([path])).toMatchObject({ wire: true, review: true });
  }
  for (const path of ["x.test.ts", "fixtures/x.ts", "agent-thread/_test-kit.ts", "session-view.test-kit.ts", "browser/x.ts"]) {
    expect(production("src/" + path)).toBe(false);
  }
});

test("external failures name the source or the budget row", () => {
  expect(rustErrors("Diff in src/main.rs:17:\n")).toEqual([expect.stringContaining("tui/src/main.rs:17 ")]);
  expect(wireErrors('+   "owner · Chat · heaviest thread, newest page | bytes: 12248 over 1",'))
    .toEqual([expect.stringMatching(/^test\/perf\/chat-timeline-ceilings\.json:\d+ /)]);
});
