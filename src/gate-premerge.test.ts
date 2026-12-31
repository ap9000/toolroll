/**
 * The pre-merge gate's choices (scripts/gate-premerge.mjs): the base it compares with (the merge base with origin/main
 * or main, HEAD~1 only when neither exists), the files changed since it, and the commands it runs, which must include
 * GitHub CI's lead, maya, direct-chat and canvas journey groups, the wire and phone budgets, the gate-change disclosure and
 * cargo fmt --check. Throwaway repositories cover the base and changed-file discovery.
 */
import { describe, expect, test } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { orderGroups } from "../scripts/e2e-parallel.mjs";
import { APP_GROUPS, baseOf, changedSince, CORE_GROUPS, dirtyTree, RUST_FILES, premergePlan } from "../scripts/gate-premerge.mjs";

const BASE = "a".repeat(40), HEAD = "b".repeat(40);
const line = (step: { file: string; args: string[] }) => [step.file.endsWith("node") ? "node" : step.file, ...step.args].join(" ");

function repo() {
  const dir = mkdtempSync(join(tmpdir(), "gate-premerge-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  const commit = (file: string, text: string) => { writeFileSync(join(dir, file), text); git("add", file); git("commit", "-qm", file); return git("rev-parse", "HEAD"); };
  return { dir, git, commit, done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("the pre-merge gate", () => {
  test("the app lane starts its longest groups first, and every group it owes has a place in that order", () => {
    const owed = /groups="([a-z,-]+)"/.exec(readFileSync(".github/workflows/journeys-app.yml", "utf8"))![1]!.split(",");
    const order = orderGroups(["no-such-group", ...owed].map(name => ({ name })), "app").map((one: { name: string }) => one.name);
    expect(order.slice(0, 3)).toEqual(["direct-chat", "canvas", "pages"]);
    // A group nobody timed would start last and run on alone, as direct-chat did (2026-12-31).
    expect(order.at(-1)).toBe("no-such-group");
    expect(order).toHaveLength(owed.length + 1);
  });

  test("compares with the merge base of origin/main, so main's later commits aren't this branch's changes", () => {
    const r = repo();
    try {
      const start = r.commit("a.txt", "1\n");
      r.git("checkout", "-q", "-b", "feature");
      r.commit("b.txt", "2\n");
      r.commit("c.txt", "3\n");
      r.git("checkout", "-q", "main");
      const later = r.commit("d.txt", "4\n");
      r.git("update-ref", "refs/remotes/origin/main", later);
      r.git("checkout", "-q", "feature");
      expect(baseOf(r.dir)).toEqual({ ref: "origin/main", sha: start });
      // Every commit of the branch, not only the last one.
      expect(changedSince(r.dir, baseOf(r.dir).sha)).toEqual(["b.txt", "c.txt"]);
      expect(changedSince(r.dir, "HEAD~1")).toEqual(["c.txt"]);
    } finally { r.done(); }
  });

  test("falls back to main, then to HEAD~1 only when neither main exists; --base names another", () => {
    const r = repo();
    try {
      const first = r.commit("a.txt", "1\n");
      r.git("checkout", "-q", "-b", "feature");
      const second = r.commit("b.txt", "2\n");
      expect(baseOf(r.dir)).toEqual({ ref: "main", sha: first });
      r.git("branch", "-m", "main", "trunk");
      expect(baseOf(r.dir)).toEqual({ ref: "HEAD~1", sha: first });
      expect(baseOf(r.dir, second)).toEqual({ ref: second, sha: second });
      expect(() => baseOf(r.dir, "no-such-ref")).toThrow(/not a commit/);
    } finally { r.done(); }
  });

  test("a node_modules symlink isn't a change, and neither is it a dirty tree", () => {
    const r = repo();
    try {
      r.commit("a.txt", "1\n");
      symlinkSync(tmpdir(), join(r.dir, "node_modules"));
      expect(changedSince(r.dir, "HEAD")).toEqual([]);
      expect(dirtyTree(r.git("status", "--porcelain"))).toBe(false);
      writeFileSync(join(r.dir, "loose.txt"), "x\n");
      expect(dirtyTree(r.git("status", "--porcelain"))).toBe(true);
    } finally { r.done(); }
  });

  test("runs the quick check and the gate-change disclosure against the base, then CI's lanes plus lead, maya, direct-chat and canvas, and the budgets", () => {
    const steps = premergePlan({ base: BASE, head: HEAD, rust: null, cargo: true });
    const lines = steps.map(line);
    expect(lines[0]).toBe(`node scripts/quick-check.mjs --base ${BASE}`);
    expect(lines[1]).toBe(`node scripts/gate-changes.mjs check --root . --base ${BASE} --head ${HEAD}`);
    expect(lines.indexOf("npm run build")).toBeLessThan(lines.findIndex(one => one.includes("e2e-parallel")));
    const app = lines.filter(one => one.includes("scripts/app-e2e.mjs"));
    expect(app).toHaveLength(2);
    expect(app[0]).toContain(`--run-groups ${CORE_GROUPS.join(",")}`);
    expect(APP_GROUPS).toEqual(["lead", "maya", "direct-chat", "canvas"]);
    expect(app[1]).toContain("--run-groups lead,maya,direct-chat,canvas");
    for (const one of [...app, ...lines.filter(one => /flows-e2e|roadmap-e2e/.test(one))]) {
      expect(one).toContain("--journeys scripted");
      expect(one).toContain("--every-group");
    }
    expect(lines).toContain("npx vitest run --config test/e2e/vitest.config.ts");
    expect(lines.some(one => one.startsWith("node scripts/decide-deck-e2e.mjs"))).toBe(true);
    expect(lines).toContain("npm run test:perf:wire");
    expect(lines).toContain("node scripts/speed-budget.mjs");
    expect(lines.some(one => one.includes("--assets-only"))).toBe(false);
    expect(lines.some(one => one.startsWith("cargo"))).toBe(false);
  });

  test("a changed Rust file adds cargo fmt --all --check in tui, and a missing cargo is a failure, not a skip", () => {
    const withCargo = premergePlan({ base: BASE, head: HEAD, rust: "tui/src/lib.rs", cargo: true }).at(-1)!;
    expect(withCargo).toMatchObject({ file: "cargo", args: ["fmt", "--all", "--check"], cwd: "tui", missing: false });
    const without = premergePlan({ base: BASE, head: HEAD, rust: "tui/src/lib.rs", cargo: false }).at(-1)!;
    expect(without.missing).toBe(true);
  });

  test("every commit of a branch since main counts, and a changed Rust file is seen wherever it is", () => {
    const r = repo();
    try {
      const start = r.commit("a.txt", "1\n");
      r.git("checkout", "-q", "-b", "feature");
      r.commit("notes.rs", "fn a() {}\n");
      r.commit("b.txt", "2\n");
      expect(baseOf(r.dir).sha).toBe(start);
      const changed = changedSince(r.dir, baseOf(r.dir).sha);
      expect(changed).toEqual(["b.txt", "notes.rs"]);
      expect(changed.some(file => RUST_FILES.some(pattern => pattern.test(file)))).toBe(true);
      expect(["src/a.ts", "docs/tui.md", "trust.rs.txt"].some(file => RUST_FILES.some(pattern => pattern.test(file)))).toBe(false);
    } finally { r.done(); }
  });
});

/**
 * The gate's journey groups against the workflows it predicts: journeys.yml's core lane names its app groups, and
 * journeys-app.yml names the advisory app groups. A workflow edit that renames, drops or moves a group fails here
 * instead of letting gate:premerge silently run a different set than GitHub CI.
 */
describe("the pre-merge gate's journey groups match the workflow files", () => {
  const root = join(import.meta.dirname, "..");
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const groupsIn = (text: string, pattern: RegExp, what: string) => {
    const found = [...text.matchAll(pattern)];
    expect(found, `${what}: expected exactly one group list`).toHaveLength(1);
    return found[0]![1]!.split(",").map(one => one.trim()).filter(Boolean);
  };

  test("CORE_GROUPS is exactly journeys.yml's core lane app groups", () => {
    const core = groupsIn(read(".github/workflows/journeys.yml"), /scripts\/app-e2e\.mjs[^\n]*--run-groups "([^"]+)"/g, "journeys.yml core lane");
    expect([...CORE_GROUPS].sort((a, b) => a.localeCompare(b))).toEqual([...core].sort((a, b) => a.localeCompare(b)));
  });

  test("APP_GROUPS is a non-empty subset of journeys-app.yml's groups", () => {
    const app = groupsIn(read(".github/workflows/journeys-app.yml"), /^\s*groups="([^"]+)"\s*$/gm, "journeys-app.yml");
    expect(APP_GROUPS.length).toBeGreaterThan(0);
    for (const group of APP_GROUPS) expect(app, `${group} isn't a journeys-app.yml group`).toContain(group);
    // The gate's two app lists don't overlap, so no group runs twice locally while GitHub runs it once.
    for (const group of APP_GROUPS) expect(CORE_GROUPS).not.toContain(group);
  });
});
