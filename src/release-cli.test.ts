import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { main } from "./cli.js";
import { deployedBuildToContinue, LEASE_DEPRECATION, runReleaseCommand } from "./release-cli.js";
import type { ReleaseAdapters, ReleaseOutcome } from "./release.js";
import { SCHEMA_VERSION } from "./store.js";

const LEASE = "0b6f3a8e-2c1d-4e5f-9a7b-1c2d3e4f5a6b";

/** Adapters that stop the release at its first check: gh is signed out. */
const signedOut = { github: { authenticated: async () => false } } as unknown as ReleaseAdapters;

describe("toolroll release <branch>", () => {
  test("a lease-shaped value is the old lease form: it warns once and returns the lease as `worker release`", async () => {
    const warned: string[] = [], handed: (readonly string[])[] = [];
    const code = await runReleaseCommand([LEASE, "--json"], () => {}, { warn: line => warned.push(line), releaseLease: async args => { handed.push(args); return 0; } });
    expect(code).toBe(0);
    expect(warned).toEqual([LEASE_DEPRECATION]);
    expect(handed).toEqual([[LEASE, "--json"]]);
  });

  test("a lease-shaped value with release options is refused as ambiguous, never guessed", async () => {
    const lines: string[] = [];
    const code = await runReleaseCommand([LEASE, "--repo", "/rv", "--json"], line => lines.push(line), { releaseLease: async () => { throw new Error("guessed"); } });
    expect(code).toBe(2);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, command: "release", reason: "ambiguous" });
  });

  test("usage slips answer with one envelope", async () => {
    for (const argv of [["a", "b"], ["main..x"], ["prepare"], ["prepare", "x"], ["0.9.119", "--no-carry"], ["b", "--full"], ["0.9.119", "--notes", "n.md"], ["b", "--limit", "nap=5"], ["b", "--frobnicate"], ["b", "--repo"]]) {
      const lines: string[] = [];
      expect(await runReleaseCommand([...argv, "--json"], line => lines.push(line)), argv.join(" ")).toBe(2);
      expect(JSON.parse(lines.join("\n")), argv.join(" ")).toMatchObject({ ok: false, command: "release", reason: "usage" });
    }
  });

  test("a version (or none: main's own) releases from main, resumed by its version, never as a branch", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "so-release-cli-"));
    for (const [argv, version] of [[["0.9.119"], "0.9.119"], [[], "0.9.120"]] as const) {
      const lines: string[] = [];
      expect(await runReleaseCommand([...argv, "--repo", "/rv", "--json"], line => lines.push(line), { adapters: signedOut, stateDir, mainVersion: async () => "0.9.120" })).toBe(3);
      expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, command: "release", step: "preflight", resume: `toolroll release ${version} --repo /rv` });
    }
  });

  test("a stop names its step and the command that continues from it", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "so-release-cli-"));
    const lines: string[] = [];
    expect(await runReleaseCommand(["toolroll/simplify-release", "--repo", "/rv"], line => lines.push(line), { adapters: signedOut, stateDir })).toBe(3);
    expect(lines).toEqual([
      "✗ Stopped at preflight: GitHub CLI is not signed in: run `gh auth login`, then rerun.",
      "  Continue from there: toolroll release toolroll/simplify-release --repo /rv",
    ]);
    lines.length = 0;
    expect(await runReleaseCommand(["toolroll/simplify-release", "--repo", "/rv", "--json"], line => lines.push(line), { adapters: signedOut, stateDir })).toBe(3);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, command: "release", reason: "github-auth", step: "preflight", resume: "toolroll release toolroll/simplify-release --repo /rv" });
  });

  test("a branch named like one of the command's words is released with --branch or after --, and resumes that way", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "so-release-cli-"));
    for (const argv of [["--branch", "status"], ["--", "status"], ["--branch=nightly"]]) {
      const lines: string[] = [];
      expect(await runReleaseCommand(["--repo", "/rv", "--json", ...argv], line => lines.push(line), { adapters: signedOut, stateDir }), argv.join(" ")).toBe(3);
      const branch = argv.at(-1)!.replace("--branch=", "");
      expect(JSON.parse(lines.join("\n")), argv.join(" ")).toMatchObject({ ok: false, command: "release", step: "preflight", resume: `toolroll release --branch ${branch} --repo /rv` });
    }
    // Bare, the word is still the command's own; a branch is named once, one way, never a guess between two.
    for (const argv of [["--branch", "a", "b"], ["--branch", "a", "--branch", "b"], ["--branch=a", "--", "b"], ["a", "--", "b"], ["--", "a", "b"]]) {
      const lines: string[] = [];
      expect(await runReleaseCommand(["--json", ...argv], line => lines.push(line), { adapters: signedOut, stateDir }), argv.join(" ")).toBe(2);
      expect(JSON.parse(lines.join("\n")), argv.join(" ")).toMatchObject({ ok: false, reason: "usage" });
    }
  });

  test("a trailing -- never turns the words before it into a branch: `release status --` is still the status read", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "so-release-cli-"));
    const database = join(stateDir, "orders.db");
    const read = async (argv: string[]) => { const lines: string[] = []; const code = await runReleaseCommand(argv, line => lines.push(line), { adapters: signedOut, stateDir, database }); return { code, out: lines.join("\n") }; };
    const plain = await read(["--json", "status"]);
    const trailing = await read(["--json", "status", "--"]);
    expect(trailing).toEqual(plain);
    expect(JSON.parse(trailing.out)).toMatchObject({ command: "release status" });
  });

  test("--release-gate shows the proof, lifts only with --yes, and takes no release options", async () => {
    const lines: string[] = [];
    const world = { database: "/s/orders.db", stateDir: "/s", now: () => new Date(), open: () => { throw new Error("not opened in this test"); }, servicePlists: () => [], processes: () => [] };
    expect(await runReleaseCommand(["--release-gate", LEASE, "--json"], line => lines.push(line), { gateWorld: world })).toBe(3);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, command: "release", reason: "error", message: expect.stringContaining("left as it is") });
    for (const argv of [["b", "--release-gate", LEASE], ["--release-gate", LEASE, "--new"], ["--release-gate"], ["b", "--yes"]]) {
      lines.length = 0;
      expect(await runReleaseCommand([...argv, "--json"], line => lines.push(line), { gateWorld: world }), argv.join(" ")).toBe(2);
      expect(JSON.parse(lines.join("\n")), argv.join(" ")).toMatchObject({ ok: false, reason: "usage" });
    }
  });

  test("the binary routes `release` to the release and `worker release` to the lease", async () => {
    const lines: string[] = [];
    expect(await main(["release", "--help"], line => lines.push(line))).toBe(0);
    expect(lines.join("\n")).toMatch(/^toolroll release \[<version>\]/);
    lines.length = 0;
    const db = join(mkdtempSync(join(tmpdir(), "so-release-cli-")), "orders.db");
    expect(await main(["worker", "release", "--json"], line => lines.push(line), { operate: { databaseFile: db } })).toBe(2);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, command: "worker release", reason: "usage" });
    lines.length = 0;
    expect(await main(["release", LEASE, "--json"], line => lines.push(line), { operate: { databaseFile: db }, release: { warn: () => {} } })).toBe(3);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, command: "worker release", message: "no such lease" });
  });
});

describe("a release the installed build started, after its deploy upgraded the database", () => {
  const world = (schema: number) => {
    const root = mkdtempSync(join(tmpdir(), "so-release-handoff-"));
    const runtime = join(root, "runtime", "dist");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "bin.js"), "");
    const database = join(root, "orders.db");
    const db = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(database);
    db.exec(`CREATE TABLE schema_version (version INTEGER NOT NULL); INSERT INTO schema_version VALUES (${schema})`);
    db.close();
    return { runtime, database };
  };
  const stopped = (step: string, runtime: string | null): ReleaseOutcome => ({ ok: false, reason: "x", message: "x", step, resume: "toolroll release b",
    file: "/j.json", journal: { deploy: runtime === null ? null : { runtime, at: "2026-11-28T00:00:00.000Z" } } } as unknown as ReleaseOutcome);

  test("a stop after the CLI names moved hands the release to the deployed build when the database is newer than this one", () => {
    const { runtime, database } = world(SCHEMA_VERSION + 2);
    for (const step of ["ci", "merge", "tag", "publish", "homebrew"]) expect(deployedBuildToContinue(stopped(step, runtime), database), step).toBe(join(runtime, "bin.js"));
  });

  test("anything else stays this build's stop: same schema, before the link, no deploy, no deployed build, a finished release", () => {
    const same = world(SCHEMA_VERSION);
    expect(deployedBuildToContinue(stopped("merge", same.runtime), same.database)).toBeNull();
    const newer = world(SCHEMA_VERSION + 1);
    for (const step of ["preflight", "check", "deploy", "link"]) expect(deployedBuildToContinue(stopped(step, newer.runtime), newer.database), step).toBeNull();
    expect(deployedBuildToContinue(stopped("merge", null), newer.database)).toBeNull();
    expect(deployedBuildToContinue(stopped("merge", join(newer.runtime, "gone")), newer.database)).toBeNull();
    expect(deployedBuildToContinue({ ok: true, journal: {}, file: "/j.json" } as unknown as ReleaseOutcome, newer.database)).toBeNull();
    expect(deployedBuildToContinue(stopped("merge", newer.runtime), join(newer.runtime, "missing.db"))).toBeNull();
  });
});
