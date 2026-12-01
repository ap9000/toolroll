// The plane continues a release whose coordinator died (src/release-resume.ts): real journal files, the real run lock
// and the journal's own budget in a scratch state folder. Nothing is spawned: `start` records what would run.
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { journalFile, readJournal, writeJournal, type ReleaseJournal } from "./release.js";
import { mainJournalFile } from "./release-main.js";
import { liveReleaseHolder, RESUME_AFTER_MS, resumeArgs, resumeOrphanedReleases, serviceCli, type ResumeWorld } from "./release-resume.js";
import { HEAL_DEADLINE_MS, HEAL_MAX } from "./release-supervise.js";
import { openStore } from "./store.js";
import { fakePid } from "../test/fake-pid.js";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const HOST = "this-host";

let dir = "", checkout = "";
let started: Array<{ args: string[]; cwd: string; log: string }> = [];
let alive = new Set<number>();
let holder: string | null = null;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "toolroll-release-resume-")));
  checkout = join(dir, "checkout");
  mkdirSync(checkout);
  started = []; alive = new Set(); holder = null;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const world = (overrides: Partial<ResumeWorld> = {}): ResumeWorld => ({
  stateDir: dir, now: () => NOW, leaseHolder: () => holder, projectOf: () => checkout, start: plan => { started.push(plan); },
  runLock: { host: HOST, pid: fakePid(0), alive: pid => alive.has(pid) }, ...overrides,
});

/** A branch release journal that stopped `stopped` (an allowed network stop six minutes ago, by default). */
function journal(fields: Partial<ReleaseJournal> = {}): { file: string; j: ReleaseJournal } {
  const j = {
    version: 1, id: "j-1", github: "owner/repo", checkout, branch: "release-1.2.3", candidate: { sha: "a".repeat(40), tree: "t".repeat(40) },
    packageName: "pkg", packageVersion: "1.2.3", tag: "v1.2.3", pr: 7, step: "deploy", task: { id: "release-1.2.3-aaaaaaa", scopeDigest: "scope" },
    approval: { by: "alex", at: ago(3_600_000) }, check: null, completion: null, deploy: null, ci: null, merge: null, tagged: null, published: null, homebrew: null,
    authority: { id: 9, generation: 1 }, intents: {}, stopped: { step: "deploy", reason: "network", message: "GitHub didn't answer.", at: ago(6 * 60_000) },
    heal: null, createdAt: ago(7_200_000), updatedAt: ago(6 * 60_000), ...fields,
  } as ReleaseJournal;
  const file = j.mode === "main" ? mainJournalFile(dir, j.packageVersion) : journalFile(dir, j.branch);
  writeJournal(file, j);
  return { file, j };
}
const lockOf = (file: string) => file.replace(/\.json$/, ".running");

describe("an allowed stop whose coordinator is gone is continued, once, by the command a person would type", () => {
  test("it starts `toolroll release` on the journal (never --new), counts the run in the journal's budget and marks the stop", async () => {
    const { file } = journal();
    const out = await resumeOrphanedReleases(world());
    expect(out).toEqual([expect.objectContaining({ file, resumed: true })]);
    expect(started).toEqual([{ args: ["release", "--branch", "release-1.2.3", "--repo", checkout], cwd: checkout, log: file.replace(/\.json$/, ".resume.log") }]);
    expect(readJournal(file)?.heal).toMatchObject({ journal: "j-1", candidate: "a".repeat(40), counts: { network: 1 }, total: 1, last: { reason: "network", step: "deploy" } });
    // The lock is free again for the command to take.
    expect(existsSync(lockOf(file))).toBe(false);
    // The next sweep finds this stop resumed already.
    expect(await resumeOrphanedReleases(world())).toEqual([expect.objectContaining({ resumed: false, why: "this stop was resumed already" })]);
    expect(started).toHaveLength(1);
  });

  test("a stop the supervisor counted before it died is not counted twice", async () => {
    const stoppedAt = ago(6 * 60_000);
    const heal = { journal: "j-1", candidate: "a".repeat(40), since: ago(3_600_000), deadline: new Date(NOW.getTime() + 3_600_000).toISOString(), counts: { network: 2 }, total: 2, last: { reason: "network", step: "deploy", at: ago(5 * 60_000) } };
    const { file } = journal({ heal, stopped: { step: "deploy", reason: "network", message: "m", at: stoppedAt } });
    await resumeOrphanedReleases(world());
    expect(started).toHaveLength(1);
    expect(readJournal(file)?.heal).toMatchObject({ counts: { network: 2 }, total: 2 });
  });

  test("a release from main resumes by its version, with --full when it was filed so; a dead holder of its lock is proved gone", async () => {
    const { file } = journal({ mode: "main", full: true, branch: "", stopped: { step: "ci", reason: "timeout", waited: "ci", message: "CI still runs.", at: ago(10 * 60_000) } });
    alive.add(1111);
    writeFileSync(lockOf(journalFile(dir, "from-main:1.2.3")), JSON.stringify({ host: HOST, pid: fakePid(1) }));
    const out = await resumeOrphanedReleases(world());
    expect(out).toEqual([expect.objectContaining({ file, resumed: true })]);
    expect(started[0]?.args).toEqual(["release", "1.2.3", "--repo", checkout, "--full"]);
  });
});

// Adversarial: everything that must keep a release for a person, or for the coordinator that still runs it.
describe("nothing is continued past a person's stop, beside a live coordinator, or past its budget", () => {
  const untouched = (file: string, before: string) => { expect(readFileSync(file, "utf8")).toBe(before); expect(existsSync(file.replace(/\.json$/, ".resumed"))).toBe(false); };

  test.each([
    ["a failed check (a person's stop)", { stopped: { step: "check", reason: "check-failed", message: "m", at: ago(600_000) } }, "its stop (check-failed) is a person's"],
    ["a waiting limit on a person (approval)", { stopped: { step: "approval", reason: "timeout", waited: "approval", message: "m", at: ago(600_000) } }, "its stop (timeout) is a person's"],
    ["a write GitHub's record didn't prove", { stopped: { step: "merge", reason: "write-unknown", message: "m", at: ago(600_000) } }, "its stop (write-unknown) is a person's"],
    ["a release being set aside (--new)", { superseding: { at: ago(600_000), task: "x", scopeDigest: null, authority: null, apart: null, steps: [], done: null } }, "it is being set aside"],
    ["a release waiting for a new approval", { needsApproval: true }, "it waits for a person's new approval"],
    ["a branch release whose task isn't filed", { task: { id: "t", scopeDigest: null } }, "its task isn't filed yet"],
    ["a recent stop (a live supervisor's pause)", { stopped: { step: "deploy", reason: "network", message: "m", at: ago(RESUME_AFTER_MS - 1_000) } }, "its stop is recent"],
    ["a release that isn't stopped (it died mid-step)", { stopped: null }, "it isn't stopped"],
  ])("%s", async (_name, fields, why) => {
    const { file } = journal(fields as Partial<ReleaseJournal>);
    const before = readFileSync(file, "utf8");
    expect(await resumeOrphanedReleases(world())).toEqual([{ file, resumed: false, why }]);
    expect(started).toEqual([]);
    untouched(file, before);
  });

  test("a live coordinator's run lock, or one held on another computer, keeps it", async () => {
    const { file } = journal();
    const before = readFileSync(file, "utf8");
    alive.add(fakePid(2));
    writeFileSync(lockOf(file), JSON.stringify({ host: HOST, pid: fakePid(2) }));
    expect((await resumeOrphanedReleases(world()))[0]).toMatchObject({ resumed: false, why: expect.stringContaining("is still running") });
    writeFileSync(lockOf(file), JSON.stringify({ host: "another-computer", pid: 1 }));
    expect((await resumeOrphanedReleases(world()))[0]).toMatchObject({ resumed: false, why: expect.stringContaining("another-computer") });
    expect(started).toEqual([]);
    untouched(file, before);
  });

  test("a live lease (its coordinator, or a person's deploy still running) keeps it, and spends nothing", async () => {
    const { file } = journal();
    const before = readFileSync(file, "utf8");
    holder = "a coordinator until later";
    expect((await resumeOrphanedReleases(world()))[0]).toMatchObject({ resumed: false, why: "its lease is held (a coordinator until later)" });
    expect(started).toEqual([]);
    untouched(file, before);
    expect(existsSync(lockOf(file))).toBe(false);
  });

  test("its budget, kept in the journal across restarts: a spent reason, the total, or the deadline ends it", async () => {
    const kept = (extra: Record<string, unknown>) => ({ journal: "j-1", candidate: "a".repeat(40), since: ago(3_600_000), deadline: new Date(NOW.getTime() + 3_600_000).toISOString(), counts: {}, total: 0, last: null, ...extra });
    for (const heal of [kept({ counts: { network: HEAL_MAX["network"] } }), kept({ total: 30 }), kept({ since: ago(HEAL_DEADLINE_MS), deadline: ago(1) })]) {
      const { file } = journal({ heal: heal as Exclude<ReleaseJournal["heal"], undefined> });
      const before = readFileSync(file, "utf8");
      expect((await resumeOrphanedReleases(world()))[0]).toMatchObject({ resumed: false, why: expect.stringMatching(/^its budget is spent/) });
      untouched(file, before);
    }
    expect(started).toEqual([]);
  });

  test("a checkout that is gone starts nothing", async () => {
    const { file } = journal();
    rmSync(checkout, { recursive: true });
    expect((await resumeOrphanedReleases(world()))[0]).toMatchObject({ file, resumed: false, why: "its checkout is gone" });
    expect(started).toEqual([]);
  });
});

test("the plane's lease reading: a live coordinator's lease holds; an expired one doesn't", () => {
  const store = openStore(":memory:");
  try {
    store.raw().prepare(`INSERT INTO release_authority (id, repo, generation, version, pr, branch, base, anchor_task, anchor_digest, approved_sha, approved_tree, tip_sha, tip_task,
      policy_json, policy_digest, verify_command, verify_digest, access_digest, state, lease_owner, lease_epoch, lease_expires, expires_at, created_at)
      VALUES (9, '/r', 1, '1.2.3', 7, 'b', 'main', 't', 'd', 'a', 't', 'a', 't', '{}', 'p', 1, 'v', 'x', 'open', 'j-1:owner', 1, ?, ?, ?)`).run(new Date(NOW.getTime() + 60_000).toISOString(), new Date(NOW.getTime() + 86_400_000).toISOString(), NOW.toISOString());
    expect(liveReleaseHolder(store, 9, NOW)).toMatch(/^a coordinator until /);
    expect(liveReleaseHolder(store, 9, new Date(NOW.getTime() + 61_000))).toBeNull();
    expect(liveReleaseHolder(store, 10, NOW)).toBeNull();
  } finally { store.close(); }
});

// Adversarial: the argv is built from journal fields; none may become an option, another version or another folder.
describe("journal fields that could change what the command does start nothing", () => {
  test.each([
    ["a branch that is an option", { branch: "--new" }, "its branch isn't a branch name the release command takes"],
    ["a branch led by a dash", { branch: "-x" }, "its branch isn't a branch name the release command takes"],
    ["a branch outside git's ref-name rules", { branch: "release/.hidden" }, "its branch isn't a branch name the release command takes"],
    ["a version carrying an option", { mode: "main", branch: "", packageVersion: "1.2.3 --new" }, "its version isn't a plain release version"],
    ["a version that isn't strict", { packageVersion: "01.2.3" }, "its version isn't a plain release version"],
    ["a relative checkout", { checkout: "checkout" }, "its checkout isn't an absolute path"],
  ])("%s", async (_name, fields, why) => {
    const { file } = journal(fields as Partial<ReleaseJournal>);
    const before = readFileSync(file, "utf8");
    expect(await resumeOrphanedReleases(world())).toEqual([expect.objectContaining({ resumed: false, why })]);
    expect(started).toEqual([]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("a checkout swapped for a link to elsewhere, or not the project Toolroll recorded, starts nothing", async () => {
    const elsewhere = join(dir, "elsewhere");
    mkdirSync(elsewhere);
    const linked = join(dir, "linked");
    symlinkSync(elsewhere, linked);
    journal({ checkout: linked });
    expect((await resumeOrphanedReleases(world()))[0]).toMatchObject({ resumed: false, why: "its checkout's real path isn't the one recorded" });
    rmSync(join(dir, "releases"), { recursive: true });
    journal();
    expect((await resumeOrphanedReleases(world({ projectOf: () => elsewhere })))[0]).toMatchObject({ resumed: false, why: "its checkout isn't the project Toolroll recorded for its task" });
    expect((await resumeOrphanedReleases(world({ projectOf: () => null })))[0]).toMatchObject({ resumed: false, why: "its checkout isn't the project Toolroll recorded for its task" });
    expect(started).toEqual([]);
  });

  test("the command is never --new or --release-gate, and a value shaped like an option is refused even past the checks", () => {
    for (const fields of [{}, { mode: "main" as const, full: true }, { full: true }]) {
      const args = resumeArgs({ ...journal(fields).j });
      expect(args).not.toContain("--new");
      expect(args).not.toContain("--release-gate");
      expect(args.filter(arg => arg.startsWith("--"))).toEqual(expect.arrayContaining(["--repo"]));
    }
    expect(() => resumeArgs({ ...journal().j, mode: "main", packageVersion: "--new" } as ReleaseJournal)).toThrow(/option of their own/);
  });

  test("the entry started is this build's own cli.js beside the running module, never one on PATH", () => {
    const build = join(dir, "dist");
    mkdirSync(build);
    writeFileSync(join(build, "release-resume.js"), "");
    expect(serviceCli(join(build, "release-resume.js"))).toBeNull();
    writeFileSync(join(build, "cli.js"), "");
    expect(serviceCli(join(build, "release-resume.js"))).toBe(join(build, "cli.js"));
    // A cli.js that is a link out of the build doesn't count.
    rmSync(join(build, "cli.js"));
    writeFileSync(join(dir, "other-cli.js"), "");
    symlinkSync(join(dir, "other-cli.js"), join(build, "cli.js"));
    expect(serviceCli(join(build, "release-resume.js"))).toBeNull();
  });
});
