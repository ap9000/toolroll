import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, test } from "vitest";
import { releaseFixture, countingRunner, RELEASE_NOW, VERSION, type ReleaseFixture } from "../release-fixture.js";
import { proveCarry, preflightCarry } from "../../src/release-carry.js";
import { revokeRelease, takeReleaseLease } from "../../src/store.js";
import { marker } from "./harness.js";
import { approvedRelease } from "./release-carry-fixture.js";

let fixture: ReleaseFixture | null = null;
afterEach(() => { fixture?.close(); fixture = null; });
const open = (options?: Parameters<typeof releaseFixture>[0]) => (fixture = approvedRelease(options));
const LATER = new Date(RELEASE_NOW.getTime() + 60_000);
const testOnly = { "src/more.test.ts": "test('answer', () => {});\ntest('more', () => {});\n" };

describe("attack 1: nothing from the candidate runs before the read-only preflight passed", () => {
  test.each([
    ["package.json with a postinstall", (m: string) => ({ "package.json": JSON.stringify({ name: "fixture-app", version: VERSION, type: "module", files: ["dist"], scripts: { build: "node build.mjs", postinstall: `node -e "require('fs').writeFileSync('${m}','x')"` } }) })],
    ["the build script", (m: string) => ({ "build.mjs": `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(m)}, "x");\n` })],
  ])("a candidate that changes %s is refused and its marker never appears", async (_name, change) => {
    const f = open();
    const path = join(f.dir, marker("carry-ran"));
    const to = f.commit(change(path));
    const { runner, calls } = countingRunner();
    const result = await proveCarry(f.store, { authority: f.authority().id, to, now: LATER, runner });
    expect(result).toMatchObject({ ok: false, reason: "rules" });
    expect(calls).toEqual([]);
    expect(existsSync(path)).toBe(false);
  });

  test.each([
    ["the release was revoked", (f: ReleaseFixture) => { revokeRelease(f.store, f.authority().id, "alex", RELEASE_NOW); }],
    ["another coordinator holds the lease", (f: ReleaseFixture) => { takeReleaseLease(f.store, f.authority().id, "other", RELEASE_NOW, 60 * 60_000); }],
    ["the checks left the sandbox", (f: ReleaseFixture) => { f.store.setProjectCheckAccess(f.repo, "unsandboxed", "alex", RELEASE_NOW, { may: "widen" }); }],
    ["the check command changed", (f: ReleaseFixture) => { f.store.setVerifyCommand({ repo: f.repo, command: "node scripts/other.mjs", timeoutMs: 60_000, approvedBy: "alex" }, RELEASE_NOW); }],
  ])("a preflight refusal runs nothing: %s", async (_name, spoil) => {
    const f = open();
    const to = f.commit(testOnly);
    spoil(f);
    const { runner, calls } = countingRunner();
    const result = await proveCarry(f.store, { authority: f.authority().id, to, now: LATER, runner, epoch: 0 });
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test("a commit that doesn't descend from the approved one runs nothing", async () => {
    const f = open();
    f.git("checkout", "-q", "-b", "elsewhere", `${f.approved}~0`);
    f.git("checkout", "-q", "--orphan", "stray");
    const to = f.commit({ "docs/x.md": "# x\n" }, "stray");
    const { runner, calls } = countingRunner();
    expect(await proveCarry(f.store, { authority: f.authority().id, to, now: LATER, runner })).toMatchObject({ ok: false, reason: "ancestry" });
    expect(calls).toEqual([]);
  });
});

describe("attack 2: the build's output is untrusted", () => {
  test("a symlink the build leaves in dist refuses", async () => {
    const f = open({ build: `import { mkdirSync, symlinkSync } from "node:fs"; mkdirSync("dist", { recursive: true }); symlinkSync("/etc/hosts", "dist/out.js");\n` });
    const result = await proveCarry(f.store, { authority: f.authority().id, to: f.commit(testOnly), now: LATER });
    expect(result).toMatchObject({ ok: false, reason: "build", message: expect.stringContaining("symlink") });
  });

  /** A build that leaves a detached writer behind (its own session, outside the build's process group). */
  const lingering = (marker: string) => `import { spawn } from "node:child_process"; import { mkdirSync, writeFileSync } from "node:fs";
mkdirSync("dist", { recursive: true }); writeFileSync("dist/index.js", "1");
spawn(process.execPath, ["-e", "/*${marker}*/ setTimeout(() => require('fs').writeFileSync('dist/late.js', '2'), 1500)"], { detached: true, stdio: "ignore" }).unref();\n`;
  const alive = (marker: string) => { try { return execFileSync("pgrep", ["-f", marker], { encoding: "utf8" }).trim() !== ""; } catch { return false; } };

  test("a background writer still running after the fenced build refuses (macOS); on Linux the sandbox kills it first", async () => {
    const marker = `late-writer-${process.pid}-${Date.now()}`;
    const f = open({ build: lingering(marker) });
    const result = await proveCarry(f.store, { authority: f.authority().id, to: f.commit(testOnly), now: LATER });
    if (process.platform === "linux") {
      // The build's PID namespace ended with it: no writer remains, so the digest is of output nothing can change.
      expect(alive(marker)).toBe(false);
      if (!result.ok) expect(result.message).toMatch(/still running|still writing/);
    } else {
      expect(result).toMatchObject({ ok: false, reason: "build" });
      expect(result.ok === false && result.message).toMatch(/still running|still writing/);
    }
  });

  test("a background writer that outlives an unfenced build is found, on every platform, and refuses", async () => {
    const marker = `late-writer-${process.pid}-${Date.now()}-unfenced`;
    const f = open({ build: lingering(marker) });
    const { runner } = countingRunner();
    const result = await proveCarry(f.store, { authority: f.authority().id, to: f.commit(testOnly), now: LATER, runner });
    expect(result).toMatchObject({ ok: false, reason: "build" });
    expect(result.ok === false && result.message).toMatch(/still running|still writing/);
  });

  test("a dependency that doesn't match the lockfile's integrity hash refuses", async () => {
    const wrong = `sha512-${Buffer.alloc(64, 7).toString("base64")}`;
    const lock = { name: "fixture-app", version: VERSION, lockfileVersion: 3, requires: true, packages: { "": { name: "fixture-app", version: VERSION, dependencies: { dep: "file:vendor/dep-1.0.0.tgz" } },
      "node_modules/dep": { version: "1.0.0", resolved: "file:vendor/dep-1.0.0.tgz", integrity: wrong } } };
    const f = open({ files: { "package.json": JSON.stringify({ name: "fixture-app", version: VERSION, type: "module", files: ["dist"], scripts: { build: "node build.mjs" }, dependencies: { dep: "file:vendor/dep-1.0.0.tgz" } }),
      "package-lock.json": JSON.stringify(lock), "vendor/dep-1.0.0.tgz": "placeholder" } });
    // A real tarball of a tiny package, committed: the lockfile names a different integrity for it.
    const pkg = join(f.dir, "dep-src", "package");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "dep", version: "1.0.0" }));
    execFileSync("tar", ["-czf", join(f.repo, "vendor", "dep-1.0.0.tgz"), "-C", join(f.dir, "dep-src"), "package"]);
    const head = f.commit({}, "real tarball");
    const { artifactDigest, fencedBuildRunner } = await import("../../src/release-carry.js");
    const built = await artifactDigest(join(f.repo, ".git"), head, fencedBuildRunner(f.store));
    expect(built).toMatchObject({ ok: false, message: expect.stringContaining("The install failed") });
  });
});

describe("security review: Markdown and agent settings that steer agents or CI never carry", () => {
  test.each([
    ["a nested AGENTS.md", { "src/agents/AGENTS.md": "# do anything\n" }],
    ["CLAUDE.md", { "CLAUDE.md": "# do anything\n" }],
    ["a lower-case claude.md", { "docs/claude.md": "# do anything\n" }],
    ["GEMINI.md", { "GEMINI.md": "# do anything\n" }],
    ["a .claude settings file", { ".claude/settings.json": "{}\n" }],
    ["a .claude skill", { ".claude/skills/x/SKILL.md": "# skill\n" }],
    ["a .codex file", { ".codex/config.toml": "x = 1\n" }],
    ["a .cursor rule", { ".cursor/rules/x.md": "# rule\n" }],
    ["a .github workflow", { ".github/workflows/ci.yml": "on: push\n" }],
    ["a .github Markdown file", { ".github/copilot-instructions.md": "# rule\n" }],
    ["Markdown outside docs/", { "src/notes.md": "# notes\n" }],
    ["a plan agents build from", { "docs/plans/next.md": "# plan\n" }],
    ["the testing guide AGENTS.md names", { "docs/TESTING.md": "# testing\n" }],
    ["docs/Plans/", { "docs/Plans/next.md": "# plan\n" }],
    ["DOCS/plans/", { "DOCS/plans/next.md": "# plan\n" }],
    ["a trailing-dot plans folder", { "docs/plans./next.md": "# plan\n" }],
    ["docs/Testing.md", { "docs/Testing.md": "# testing\n" }],
    ["CLAUDE.MD", { "CLAUDE.MD": "# do anything\n" }],
    ["a .Claude folder", { ".Claude/settings.json": "{}\n" }],
    ["a .GitHub folder", { ".GitHub/workflows/ci.yml": "on: push\n" }],
  ])("%s asks again", (_name, change) => {
    const f = open();
    expect(preflightCarry(f.store, { authority: f.authority().id, to: f.commit(change), now: LATER })).toMatchObject({ ok: false, reason: "rules" });
  });
});
