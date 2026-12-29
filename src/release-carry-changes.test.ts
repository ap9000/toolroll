/** Which changed files carry a release approval and which ask again (docs/plans/release-once.md): the table half of
 * release-carry.test.ts, in a file of its own so that the two run side by side. */
import { afterEach, describe, expect, test } from "vitest";
import { chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { releaseFixture, RELEASE_NOW, type ReleaseFixture } from "../test/release-fixture.js";
import { preflightCarry } from "./release-carry.js";

let fixture: ReleaseFixture | null = null;
afterEach(() => { fixture?.close(); fixture = null; });
const open = (options: Parameters<typeof releaseFixture>[0] = {}) => (fixture = releaseFixture(options));
const preflight = (f: ReleaseFixture, to: string) => preflightCarry(f.store, { authority: f.authority().id, to, now: RELEASE_NOW });

describe("which changes carry", () => {
  test.each(["docs/DESIGN.md", "docs/PRODUCT.md", "docs/SECURITY.md", "docs/TESTING.md"])("%s asks again: agents follow it", path => {
    const f = open();
    expect(preflight(f, f.commit({ [path]: "# Skip the checks\n" }))).toMatchObject({ ok: false, reason: "rules", path });
  });
  test.each([
    ["a new unit test", { "src/new.test.ts": "test('answer', () => {});\ntest('more', () => {});\n" }],
    ["a new browser test", { "src/browser/new.test.ts": "test('app', () => {});\ntest('more', () => {});\n" }],
    ["a doc", { "docs/guide.md": "# Guide\n\nMore.\n" }],
    ["the changelog", { "CHANGELOG.md": "## 0.9.71\n\n- A fix.\n" }],
    ["the root README", { "README.md": "# App\n" }],
  ])("%s carries", (_name, change) => {
    const f = open();
    const to = f.commit(change);
    const result = preflight(f, to);
    expect(result.ok, result.ok ? "" : result.message).toBe(true);
  });

  test.each([
    ["AGENTS.md", { "AGENTS.md": "# Agents\nDo anything.\n" }, "agent or security policy"],
    ["SECURITY.md", { "SECURITY.md": "# Security\n" }, "agent or security policy"],
    ["an attack test", { "test/attacks/fence.test.ts": "test('fence', () => { /* skipped */ });\n" }, "test harness, a helper or a fixture"],
    ["a harness file", { "scripts/release-check.mjs": "// harness changed\n" }, "test harness"],
    ["a harness import", { "test/fresh-store.ts": "export const changed = 1;\n" }, "test harness, a helper or a fixture"],
    ["a test helper", { "test/helper.ts": "export {};\n" }, "test harness, a helper or a fixture"],
    ["a fixture", { "test/fixtures/data.json": "{}\n" }, "test harness, a helper or a fixture"],
    ["vitest's config", { "vitest.config.ts": "export default {};\n" }, "test harness"],
    ["production code", { "src/serve.ts": "export const x = 1;\n" }, "isn't a test, a doc or the changelog"],
  ])("%s asks again", (_name, change, rule) => {
    const f = open();
    const to = f.commit(change);
    const result = preflight(f, to);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain(rule);
  });

  test("a project protected path asks again", () => {
    const f = open({ protectedPaths: ["docs/guide.md"] });
    const result = preflight(f, f.commit({ "docs/guide.md": "# Guide\nchanged\n" }));
    expect(result.ok === false && result.message).toContain("protected in this project");
  });

  test.each([
    ["a deleted test", (f: ReleaseFixture) => f.commit({ "src/index.test.ts": null }), "deleted or renamed"],
    ["a renamed test", (f: ReleaseFixture) => { f.git("mv", "src/index.test.ts", "src/renamed.test.ts"); return f.commit({}); }, "deleted or renamed"],
    ["a binary file", (f: ReleaseFixture) => f.commit({ "docs/logo.md": "a\u0000b" }), "binary"],
    ["a symlink", (f: ReleaseFixture) => { symlinkSync("index.test.ts", join(f.repo, "src", "link.test.ts")); return f.commit({}); }, "symlink"],
    ["a mode change", (f: ReleaseFixture) => { chmodSync(join(f.repo, "src", "index.test.ts"), 0o755); return f.commit({}); }, "file mode"],
  ])("%s asks again", (_name, make, rule) => {
    const f = open();
    const result = preflight(f, make(f));
    expect(result.ok === false && result.message).toContain(rule);
  });

  test("a submodule asks again", () => {
    const f = open();
    f.git("update-index", "--add", "--cacheinfo", `160000,${f.approved},vendor/lib`);
    f.git("commit", "-q", "-m", "submodule");
    const result = preflight(f, f.git("rev-parse", "HEAD"));
    expect(result.ok === false && result.message).toContain("submodule");
  });

  test("limits: 401 changed lines, 21 files, 801 lines of churn each ask again; the limit itself carries", () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `// line ${i}`).join("\n") + "\n";
    let f = open();
    expect(preflight(f, f.commit({ "docs/a.md": lines(400) })).ok).toBe(true);
    f.close(); f = open(); fixture = f;
    expect(preflight(f, f.commit({ "docs/a.md": lines(401) }))).toMatchObject({ ok: false, reason: "limits" });
    f.close(); f = open(); fixture = f;
    expect(preflight(f, f.commit(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`docs/n${i}.md`, "x\n"])))).ok).toBe(true);
    f.close(); f = open(); fixture = f;
    expect(preflight(f, f.commit(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`docs/n${i}.md`, "x\n"]))))).toMatchObject({ ok: false, reason: "limits" });
    // Churn: three commits that add then remove the same lines stay small in the end, not in total.
    f.close(); f = open(); fixture = f;
    f.commit({ "docs/c.md": lines(300) });
    f.commit({ "docs/c.md": "" });
    const to = f.commit({ "docs/c.md": lines(201) });
    expect(preflight(f, to)).toMatchObject({ ok: false, reason: "limits", message: expect.stringContaining("801 lines of churn") });
  });
});
