import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { suggestQuickChecks } from "./quick-checks.js";
import { quickCheckLines } from "./quick-checks-cli.js";

let root: string, repo: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "quick-check-")));
  repo = join(root, "project");
  mkdirSync(repo);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test.each<[Record<string, string>, string[]]>([
  [{ "package.json": JSON.stringify({ scripts: { "check:quick": "touch ran", typecheck: "secret", lint: "eslint", test: "test", "test; touch ran": "x" } }),
    "pnpm-lock.yaml": "", ".github/workflows/ci.yml": "- run: pnpm lint\n- run: pnpm lint" }, ["pnpm check:quick", "pnpm lint", "pnpm typecheck"]],
  [{ "package.json": "{", Makefile: "check: build\n\ttouch ran\n", "Cargo.toml": "[workspace]\n", "go.mod": "module shop" }, ["make check", "cargo check", "go test ./..."]],
  [{ "pyproject.toml": "[tool.pytest.ini_options]\n[tool.ruff]\n" }, ["ruff check .", "python -m pytest"]],
  [{ ".github/workflows/check.yaml": "steps:\n  - run: cargo check --workspace\n  - run: make check && touch ran\n", ".gitlab-ci.yml": "script:\n  - pytest -q" }, ["cargo check --workspace", "pytest -q"]],
  [{ ".github/workflows/ci.yml": "run: npm test; echo secret", "package.json": '{"scripts":{"lint && echo secret":"x"}}', Makefile: "lint;touch ran:\n" }, []],
  [{}, []],
])("only known commands reach a decision, with one best choice and at most three distinct choices (%#)", async (files, commands) => {
  for (const [name, body] of Object.entries(files)) {
    const path = join(repo, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
  }
  expect(await suggestQuickChecks(repo)).toEqual(commands.map((command, i) => ({ command, best: i === 0 })));
});

test("neither linked files, linked workflow directories nor oversized manifests supply choices", async () => {
  mkdirSync(join(root, "workflows"));
  writeFileSync(join(root, "workflows", "ci.yml"), "run: make test");
  symlinkSync(root, join(repo, ".github"));
  writeFileSync(join(root, "outside"), "check:\n[workspace]");
  symlinkSync(join(root, "outside"), join(repo, "Makefile"));
  linkSync(join(root, "outside"), join(repo, "Cargo.toml"));
  writeFileSync(join(repo, "go.mod"), "module shop\n");
  truncateSync(join(repo, "go.mod"), 1024 * 1024);
  expect(await suggestQuickChecks(repo)).toEqual([]);
});

test("the CLI preview quotes the repository and the whole command without approving either", () => {
  const lines: string[] = [];
  quickCheckLines("/repo/it's $(echo bad)", [{ command: "make test", best: true }], line => lines.push(line));
  expect(lines.find(line => line.includes("verify set"))?.trim()).toBe("toolroll verify set --repo '/repo/it'\\''s $(echo bad)' --quick 'make test'");
});
