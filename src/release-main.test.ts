import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readReleaseFiles } from "./release-files.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { gateTaskId, journalFile, readJournal, REQUIRED_PR_CHECKS, REQUIRED_PR_CHECKS_WORKFLOW, RELEASE_TAG_CHECKS, runRelease, type CheckRun, type GateState, type HomebrewState, type ReleaseAdapters } from "./release.js";
import type { MainProof } from "./release-main.js";
import { DatabaseSync } from "node:sqlite";
import { purposeCheckMode, readReleaseCheckPurpose } from "./contracts/release-terms.js";
import { liveSchemaProblem, runReleaseCommand } from "./release-cli.js";
import { changelog } from "../scripts/review-lint.mjs";
import { recordReleaseCi } from "./release-approval.js";
import { releaseCiOf } from "./release-refusal.js";
import { githubJson, mainReads, prepareRelease, releaseAdapters, type Exec } from "./release-adapters.js";
import { world as branchWorld } from "../test/release-world.js";
import { openStore, SCHEMA_VERSION } from "./store.js";
import { bumpVersion, changelogWith, firstParentAfter, harnessChanges, mainJournalFile, sameRelease } from "./release-main.js";

const M = "a".repeat(40), TREE = "c".repeat(40), HEAD = "d".repeat(40), LATER = "e".repeat(40), PARENT = "f".repeat(40), OTHER = "9".repeat(40);
const OLD = "/state/runtime-old/dist", NEW = "/state/runtime-new/dist";
const T0 = Date.parse("2026-11-25T09:00:00.000Z");
const PROOF: MainProof = { sha: M, tree: TREE, pr: 520, head: HEAD, branch: "release-0.9.119" };
const passing = (names: readonly string[], workflow?: string): CheckRun[] => names.map((name, i) => ({ name, status: "completed", conclusion: "success", id: i + 1, app: "github-actions", suite: 1,
  workflowPath: workflow ?? (REQUIRED_PR_CHECKS_WORKFLOW as Record<string, string>)[name] ?? ".github/workflows/ci.yml" }));
const NOT_FILED: GateState = { exists: false, candidate: null, scopeDigest: null, approval: null, result: null, failed: null, completion: null };

/** A scripted world for a release from main: GitHub's proof, main's history, the plane and the installed Toolroll. */
function world() {
  const s = {
    now: T0,
    pull: { kind: "merged", pr: 520, sha: M } as Awaited<ReturnType<NonNullable<ReleaseAdapters["github"]["main"]>["pull"]>>,
    /** What each proof answers, in order (the last repeats). */
    proofs: [{ ok: true as const, ...PROOF }] as ({ ok: true } & MainProof | { ok: false; why: string })[],
    proofCalls: 0,
    firstParent: [{ ok: true as const, after: [] as string[] }] as ({ ok: true; after: string[] } | { ok: false; why: string })[],
    fpCalls: 0,
    headChecks: passing([...REQUIRED_PR_CHECKS, "node 26 · SQLite"]) as CheckRun[],
    files: new Map([["package.json", JSON.stringify({ name: "toolroll", version: "0.9.119" })], ["CHANGELOG.md", "# Changelog\n\n## 0.9.119 — 2026-11-25\n\n- From main.\n"]]),
    gate: NOT_FILED, gateId: null as string | null,
    coverage: "deploy" as string | null,
    installed: { services: [OLD], clis: [{ name: "toolroll", runtime: OLD as string | null }, { name: "standing-orders", runtime: OLD as string | null }] },
    commits: new Map([[OLD, OTHER]]),
    tags: new Map<string, string>(), published: false,
    brew: { kind: "missing" } as HomebrewState,
    proved: [] as string[],
    proofFailed: [] as string[],
    filed: [] as unknown[],
    calls: [] as string[], said: [] as string[],
  };
  const adapters: ReleaseAdapters = {
    now: () => new Date(s.now),
    sleep: async ms => {
      s.now += ms;
      // A person approves; then the plane's deploy check passes on the release commit.
      if (s.gate.exists && s.gate.approval === null) s.gate.approval = { by: "alex", at: new Date(s.now).toISOString(), digest: "scope-1", basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
      else if (s.gate.approval !== null && s.gate.result === null) s.gate.result = { run: 3300, head: M, check: "passed", level: "full", receipt: "receipt-1", worktree: "/worktrees/release", coverage: s.coverage };
    },
    say: line => { s.said.push(line); },
    release: {
      authority: async () => null, live: async () => ({ applies: false, ok: true, why: null }),
      lease: async () => ({ ok: false, why: "unused" }), renew: async () => false, carry: async () => ({ ok: false, message: "unused" }),
      reserve: async () => ({ ok: false, why: "unused" }), start: async () => false, finish: async () => false, needsApproval: async () => false, operations: async () => [],
      proved: async input => { s.proved.push(`${input.taskId}@${s.calls.length}`); },
      proofFailed: async input => { s.proofFailed.push(input.why); },
    },
    repo: {
      github: async () => "ap9000/toolroll", sync: async () => {}, remoteHead: async () => null, deleteBranch: async () => { s.calls.push("deleteBranch"); },
      tree: async sha => { if (sha !== M) throw new Error(`no ${sha}`); return TREE; },
      fileAt: async (_sha, path) => s.files.get(path) ?? null,
    },
    toolroll: {
      installed: async () => structuredClone(s.installed),
      runtimeCommit: async runtime => s.commits.get(runtime) ?? null,
      gate: async id => (id === s.gateId ? structuredClone(s.gate) : NOT_FILED),
      fileGate: async input => { s.gateId = input.taskId; s.filed.push(input); s.gate = { ...NOT_FILED, exists: true, candidate: input.candidate, scopeDigest: "scope-1" }; s.calls.push("fileGate"); return { scopeDigest: "scope-1" }; },
      complete: async (_task, receipt) => { s.gate.completion = { actor: "alex", at: new Date(s.now).toISOString(), digest: receipt }; s.calls.push("complete"); return { ok: true }; },
      busy: async () => ({ running: 0, tasks: [] }),
      recoverDeploy: async () => ({ ok: true }), deploymentIdle: async () => true,
      deploy: async () => { s.commits.set(NEW, M); s.installed = { ...s.installed, services: [NEW] }; s.calls.push("deploy"); return { ok: true, runtime: NEW }; },
      cliLinks: async () => [{ name: "toolroll", path: "/usr/local/bin/toolroll", before: `${OLD}/bin.js` }, { name: "standing-orders", path: "/usr/local/bin/standing-orders", before: `${OLD}/bin.js` }],
      switchLinks: async () => { s.calls.push("switchLinks"); s.installed = { ...s.installed, clis: s.installed.clis.map(one => ({ ...one, runtime: NEW })) }; },
    },
    github: {
      authenticated: async () => true,
      pullRequest: async () => { throw new Error("a release from main never reads a branch's pull request"); },
      checks: async (_repo, sha, options) => sha === HEAD ? structuredClone(s.headChecks).map(run => ({ ...run, head: sha }))
        : options?.tag !== undefined ? passing(RELEASE_TAG_CHECKS, ".github/workflows/publish.yml").map(run => ({ ...run, head: sha })) : [],
      merge: async () => { throw new Error("a release from main never merges"); },
      mainHead: async () => LATER, contains: async () => true,
      upToDateRequired: async () => ({ effective: true, missing: [], notYetRequired: [] }),
      tag: async (_repo, tag) => s.tags.get(tag) ?? null,
      createTag: async (_repo, tag, sha) => { s.tags.set(tag, sha); s.published = true; s.calls.push("createTag"); },
      release: async () => s.published,
      main: {
        pull: async () => structuredClone(s.pull),
        prove: async () => { s.calls.push("prove"); return structuredClone(s.proofs[Math.min(s.proofCalls++, s.proofs.length - 1)]!); },
        firstParent: async () => structuredClone(s.firstParent[Math.min(s.fpCalls++, s.firstParent.length - 1)]!),
        changedSince: async () => [".github/workflows/ci.yml", "src/serve.ts", "package.json"],
      },
    },
    registry: { published: async () => s.published },
    homebrew: {
      repo: "ap9000/homebrew-toolroll", checked: async () => false, statuses: async () => [], state: async () => structuredClone(s.brew),
      propose: async () => { s.brew = { kind: "proposed", pr: 12, head: OTHER }; s.calls.push("propose"); return { pr: 12, head: OTHER }; },
      verified: async () => ({ ok: true }), merge: async () => { s.brew = { kind: "current" }; s.calls.push("brewMerge"); },
    },
  };
  return { s, adapters };
}

const options = (dir: string, extra: Partial<Parameters<typeof runRelease>[0]> = {}) => ({ branch: "release-0.9.119", version: "0.9.119", checkout: "/rv", stateDir: dir, pollMs: 15_000, ...extra });
const stateDir = () => mkdtempSync(join(tmpdir(), "so-release-main-"));

describe("toolroll release <version>: a release from main", () => {
  test("proves before filing, before the deploy and before the tag; never merges; tags the release commit", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: true });
    expect(s.calls).toEqual(["prove", "fileGate", "complete", "prove", "deploy", "switchLinks", "prove", "createTag", "propose"]);
    expect(s.tags.get("v0.9.119")).toBe(M);
    // The plane keeps each proof for the task (its deploy gates require one after the approval).
    expect(s.proved.length).toBe(3);
    expect(s.filed[0]).toMatchObject({ candidate: M, release: { version: "0.9.119", pr: 520, branch: "release-0.9.119", noCarry: true, main: { full: false } } });
    expect(readJournal(mainJournalFile(dir, "0.9.119"))).toMatchObject({ mode: "main", step: "homebrew", published: expect.anything(), candidate: { sha: M, tree: TREE }, merge: { sha: M }, tagged: { sha: M }, ci: null });
    // The harness changed since 0.9.118: said, never forced.
    expect(s.said.join("\n")).toMatch(/\.github\/workflows\/ci\.yml.*--full --new/);
  });

  test("a matching task filed elsewhere stops the gate and the suggested restart uses an unused id", async () => {
    const dir = stateDir(), { s, adapters } = world();
    const id = gateTaskId("0.9.119", M);
    s.gateId = id;
    s.gate = { ...NOT_FILED, exists: true, candidate: M, scopeDigest: "scope-1" };
    const gate = adapters.toolroll.gate.bind(adapters.toolroll);
    adapters.toolroll.gate = task => gate(task === id + "-2" ? id : task);
    adapters.release!.supersede = async () => { throw new Error("must not set aside someone else's task"); };
    const stopped = await runRelease(options(dir), adapters);
    expect(stopped).toMatchObject({ ok: false, step: "gate", resume: "toolroll release 0.9.119 --repo /rv --new" });
    expect(s.calls).toEqual(["prove"]);
    expect(await runRelease(options(dir, { fresh: true }), adapters)).toMatchObject({ ok: true });
    expect(s.gateId).toBe(id + "-3");
  });

  test.each(["filed", "approved"] as const)("starting over on the same commit puts its own %s task away before asking again", async at => {
    const dir = stateDir(), { s, adapters } = world();
    const id = gateTaskId("0.9.119", M);
    const put: string[] = [];
    adapters.release!.supersede = async input => { expect(s.filed).toHaveLength(1); put.push(input.taskId); return { state: "done", steps: ["approval revoked"] }; };
    const file = adapters.toolroll.fileGate.bind(adapters.toolroll);
    if (at === "filed") adapters.toolroll.fileGate = async input => { await file(input); throw new Error("lost answer"); };
    else s.firstParent = [{ ok: true, after: [] }, { ok: false, why: "GitHub is down" }];
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false });
    expect(s.gateId).toBe(id);
    adapters.toolroll.fileGate = file;
    const gate = adapters.toolroll.gate.bind(adapters.toolroll);
    adapters.toolroll.gate = async task => task === id + "-2" && s.gateId === id ? { ...NOT_FILED } : gate(task);
    s.firstParent = [{ ok: true, after: [] }];
    await runRelease(options(dir, { fresh: true }), adapters);
    expect(put).toEqual([id]);
    expect(s.gateId).toBe(id + "-2");
  });

  test("a deploy that upgrades the database is still followed by the approval check, read by the deployed build", async () => {
    const dir = stateDir(), { s, adapters } = world();
    const gate = adapters.toolroll.gate.bind(adapters.toolroll), deploy = adapters.toolroll.deploy.bind(adapters.toolroll);
    let upgraded = false;
    adapters.toolroll.deploy = async (...args) => { const result = await deploy(...args); upgraded = true; return result; };
    const readers: (string | undefined)[] = [];
    adapters.toolroll.gate = async (id, bin) => {
      if (upgraded) { readers.push(bin); if (bin === undefined) throw new Error("this build can't open the upgraded database"); }
      return gate(id);
    };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls).toContain("switchLinks");
    const bin = join(readJournal(mainJournalFile(dir, "0.9.119"))!.deploy!.runtime, "bin.js");
    expect(readers).toEqual([bin, bin]);
  });

  test("the deployed build named for a read is the one that runs", async () => {
    const ran: string[][] = [];
    const run: Exec = async (file, args) => { ran.push([file, ...args]); return { code: 0, stdout: JSON.stringify({ ok: true, scope: {} }), stderr: "" }; };
    await releaseAdapters({ checkout: "/rv", run }).toolroll.gate("release-1", "/runtime/dist/bin.js");
    expect(ran).toEqual([[process.execPath, "/runtime/dist/bin.js", "task", "show", "release-1", "--json"]]);
  });

  test("a stop after a collision never makes a restart touch the task or choose its id", async () => {
    const dir = stateDir(), { s, adapters } = world();
    const id = gateTaskId("0.9.119", M);
    s.gateId = id;
    s.gate = { ...NOT_FILED, exists: true, candidate: M, scopeDigest: "scope-1" };
    adapters.release!.supersede = async () => { throw new Error("must not set aside someone else's task"); };
    const gate = adapters.toolroll.gate.bind(adapters.toolroll);
    adapters.toolroll.gate = async task => task === id ? { ...NOT_FILED, exists: true, candidate: M, scopeDigest: "scope-1" } : gate(task);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "conflict" });
    s.firstParent = [{ ok: false, why: "GitHub is down" }];
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "drift" });
    s.firstParent = [{ ok: true, after: [] }];
    expect(await runRelease(options(dir, { fresh: true }), adapters)).toMatchObject({ ok: true });
    expect(s.gateId).toBe(id + "-2");
  });

  test("a collision at task add cannot become a lost answer on resume", async () => {
    const dir = stateDir(), { s, adapters } = world();
    const run: Exec = async () => {
      s.gateId = gateTaskId("0.9.119", M);
      s.gate = { ...NOT_FILED, exists: true, candidate: M, scopeDigest: "scope-1" };
      return { code: 1, stdout: JSON.stringify({ ok: false, reason: "exists" }), stderr: "" };
    };
    const { toolroll } = releaseAdapters({ checkout: "/rv", run });
    adapters.toolroll.fileGate = toolroll.fileGate.bind(toolroll);
    for (const attempt of ["start", "resume"]) {
      expect(await runRelease(options(dir), adapters), attempt).toMatchObject({ ok: false, step: "gate", reason: "conflict" });
    }
    expect(s.calls).toEqual(["prove", "prove"]);
  });

  test("a lost filing answer resumes the same task and records its proof before approval", async () => {
    const dir = stateDir(), { s, adapters } = world();
    const file = adapters.toolroll.fileGate.bind(adapters.toolroll);
    adapters.toolroll.fileGate = async input => { await file(input); throw new Error("lost answer"); };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "gate" });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.filed).toHaveLength(1);
    expect(s.proved[0]).toBe(`${s.gateId}@3`);
  });

  test("discloses the local iPhone build once before approval, even when GitHub checks are read again", async () => {
    const { s, adapters } = world();
    s.headChecks.push({ ...s.headChecks[0]!, name: "App build (Simulator, unsigned)", id: 301, suite: 2,
      workflowPath: ".github/workflows/ios.yml", conclusion: "skipped" });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    const notices = s.said.filter(line => line.includes("GitHub skipped the iPhone build"));
    expect(notices).toEqual([expect.stringMatching(/on this Mac before the push/)]);
    expect(s.said.indexOf(notices[0]!)).toBeLessThan(s.said.findIndex(line => line.includes("needs your approval")));
  });

  test.each([true, false])("earlier failures reach the approval card before the request (whole history %s)", async complete => {
    const dir = stateDir(), { s, adapters } = world();
    const job = { ...s.headChecks[0]!, name: "macos shard 3/5", id: 301 };
    s.headChecks.push({ ...job, conclusion: "failure" }, { ...job, id: 302 });
    adapters.github.complete = async (_, sha) => complete && sha === HEAD;
    const seen: unknown[] = [];
    adapters.release!.ready = {
      ci: async input => { seen.push(input); }, asked: async () => { seen.push("asked"); },
      verified: async () => {}, stopped: async () => {},
    };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    const words = "macos shard 3/5 failed once, then passed on a re-run";
    expect(seen).toEqual([expect.objectContaining({ candidate: M, state: "passed", history: expect.stringContaining(words) }), "asked"]);
    expect(readJournal(mainJournalFile(dir, "0.9.119"))?.main).toMatchObject({ failures: [{ id: 301, name: job.name }], complete });
    expect(s.said.join("\n")).toContain(words);
    expect(s.said.join("\n").includes("history is incomplete")).toBe(!complete);
  });

  test("many failed jobs survive in the journal and the summary round-trips through the action ledger", async () => {
    const dir = stateDir(), { s, adapters } = world();
    for (let i = 0; i < 100; i++) {
      const job = { ...s.headChecks[0]!, name: i === 0 ? 'macOS "build"' : `shard ${i} ${'"'.repeat(100)}`, id: 301 + i * 2 };
      s.headChecks.push({ ...job, conclusion: "failure" }, { ...job, id: job.id + 1 });
    }
    const store = openStore(":memory:");
    try {
      const taskId = gateTaskId("0.9.119", M);
      store.createTask({ id: taskId, title: "Verify release" }, new Date(T0));
      adapters.release!.ready = {
        ci: async input => { recordReleaseCi(store, { ...input, now: new Date(T0) }); },
        asked: async () => {}, verified: async () => {}, stopped: async () => {},
      };
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
      const main = readJournal(mainJournalFile(dir, "0.9.119"))!.main!;
      expect(main.failures).toHaveLength(100);
      expect(main.history).toContain('macOS "build" failed once, then passed on a re-run. 99 more failed attempts.');
      expect(releaseCiOf(store, taskId, M)).toMatchObject({ state: "passed", history: main.history, failed: [], runs: [] });
    } finally { store.close(); }
  });

  test.each(["link", "tag"] as const)("lost standing before %s stops publication, even after deployment", async step => {
    for (const change of ["inactive", "scope", "proof", "signer"]) {
      const dir = stateDir(), { s, adapters } = world();
      const invalidate = () => {
        if (change === "inactive") s.gate.approval!.active = false;
        if (change === "scope") s.gate.scopeDigest = "changed";
        if (change === "proof") s.gate.approval!.person = { ok: false, why: "no proof" };
        if (change === "signer") s.gate.approval!.by = "other";
      };
      const links = adapters.toolroll.cliLinks.bind(adapters.toolroll), prove = adapters.github.main!.prove.bind(adapters.github.main!);
      adapters.toolroll.cliLinks = async () => { if (step === "link") invalidate(); return links(); };
      adapters.github.main!.prove = async (...args) => {
        const result = await prove(...args);
        if (step === "tag" && s.calls.includes("switchLinks")) invalidate();
        return result;
      };
      expect(await runRelease(options(dir), adapters), change).toMatchObject({ ok: false, step, message: expect.stringContaining("this Mac") });
      expect(s.calls.includes("switchLinks")).toBe(step === "tag");
      expect(s.tags.size).toBe(0);
      expect(s.calls).not.toContain("propose");
    }
  });

  test("a lost tag answer can finish publication after the approver leaves", async () => {
    const dir = stateDir(), { s, adapters } = world();
    const tag = adapters.github.createTag.bind(adapters.github);
    adapters.github.createTag = async (...args) => { await tag(...args); throw new Error("interrupted"); };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "tag" });
    s.gate.approval!.active = false;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls.filter(call => call === "createTag")).toHaveLength(1);
  });

  test("commits appended to main after the release commit change nothing: they go in the next release", async () => {
    const { s, adapters } = world();
    s.firstParent = [{ ok: true, after: [] }, { ok: true, after: [LATER] }];
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.tags.get("v0.9.119")).toBe(M);
    expect(s.said.join("\n")).toMatch(/1 later commit on main goes in the next release/);
  });

  test("a release commit rewritten off main or removed stops before the deploy; nothing is deployed or tagged", async () => {
    const { s, adapters } = world();
    s.firstParent = [{ ok: true, after: [] }, { ok: false, why: `${M.slice(0, 7)} isn't on main's first-parent history` }];
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "drift", step: "deploy" });
    expect(s.calls).not.toContain("deploy");
    expect(s.tags.size).toBe(0);
  });

  test("a proof that fails files nothing and says the one way on", async () => {
    const { s, adapters } = world();
    s.proofs = [{ ok: false, why: "node 22 · macos-latest: failure in .github/workflows/release-candidate.yml run 7" }];
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "proof" });
    expect(s.calls).toEqual(["prove"]);
    expect(outcome.ok === false && outcome.message).toBe("0.9.119 can't be released from aaaaaaa: node 22 · macos-latest: failure in .github/workflows/release-candidate.yml run 7. Nothing was checked, deployed, tagged or published. Merge a release pull request for 0.9.119 (`toolroll release prepare 0.9.119`), then run `toolroll release 0.9.119`.");
  });

  test("a newer attempt failing while the approval waited stops the deploy (the proof is complete again right before it)", async () => {
    const { s, adapters } = world();
    s.proofs = [{ ok: true, ...PROOF }, { ok: false, why: "node 24 · macos-latest: failure in .github/workflows/ci.yml run 9" }];
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "proof", step: "deploy" });
    expect(outcome.ok === false && outcome.message).toMatch(/Nothing was deployed, tagged or published/);
    expect(s.calls).not.toContain("deploy");
    // The plane is told, so the proof it kept from before the approval waited deploys nothing directly either.
    expect(s.proofFailed).toEqual([expect.stringMatching(/node 24 · macos-latest/)]);
  });

  test("a re-proof that errors (not a refusal) also voids the kept proof", async () => {
    const { s, adapters } = world();
    s.proofs = [{ ok: true, ...PROOF }];
    const prove = adapters.github.main!.prove;
    let calls = 0;
    adapters.github.main!.prove = async (...args) => { if (++calls === 2) throw new Error("GitHub didn't answer"); return prove(...args); };
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome.ok).toBe(false);
    expect(s.calls).not.toContain("deploy");
    expect(s.proofFailed).toEqual([expect.stringMatching(/GitHub didn't answer/)]);
  });

  test("resuming an interrupted deploy proves the release commit again before recovering it", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const deploy = adapters.toolroll.deploy.bind(adapters.toolroll);
    let lost = true;
    adapters.toolroll.deploy = async input => { if (lost) { lost = false; s.calls.push("deploy-lost"); throw new Error("the coordinator was killed during the deploy"); } return deploy(input); };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy" });
    const before = s.calls.length;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls.slice(before, before + 2)).toEqual(["prove", "prove"]);
  });

  test("a resume binds to the same commit, tree, pull request and head: a different proof stops it", async () => {
    const { s, adapters } = world();
    s.proofs = [{ ok: true, ...PROOF }, { ok: true, ...PROOF, head: OTHER }];
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "drift", step: "deploy" });
    expect(s.calls).not.toContain("deploy");
  });

  test("another reported check failing on the tested head (not a required one) stops the release", async () => {
    const { s, adapters } = world();
    s.headChecks = passing([...REQUIRED_PR_CHECKS, "node 26 · SQLite"]).map(run => run.name === "node 26 · SQLite" ? { ...run, conclusion: "failure" } : run);
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "ci-failed" });
    expect(s.calls).toEqual(["prove"]);
  });

  test("a release pull request still open is merged like any other first; one from another branch never stands in", async () => {
    const open = world();
    open.s.pull = { kind: "open", pr: 520, head: HEAD };
    expect(await runRelease(options(stateDir()), open.adapters)).toMatchObject({ ok: false, reason: "not-merged", message: "Releases now go from main. Merge #520 like any pull request once its checks pass, then run `toolroll release 0.9.119`." });
    const elsewhere = world();
    elsewhere.s.proofs = [{ ok: true, ...PROOF, branch: "feature/x" }];
    expect(await runRelease(options(stateDir()), elsewhere.adapters)).toMatchObject({ ok: false, reason: "proof" });
    expect(elsewhere.s.calls).toEqual(["prove"]);
  });

  test("deploys only on the deploy check (or the full one); a check that doesn't say what it covered stops before the deploy", async () => {
    const unnamed = world();
    unnamed.s.coverage = null;
    expect(await runRelease(options(stateDir()), unnamed.adapters)).toMatchObject({ ok: false, reason: "check-level", step: "check" });
    expect(unnamed.s.calls).not.toContain("deploy");
    // --full: a deploy check's result is not the full check it was approved for.
    const full = world();
    expect(await runRelease(options(stateDir(), { full: true }), full.adapters)).toMatchObject({ ok: false, reason: "check-level", step: "check" });
    expect(full.s.filed[0]).toMatchObject({ release: { main: { full: true } } });
  });

  test("a failed deploy check says what didn't happen and the one way on", async () => {
    const { s, adapters } = world();
    adapters.sleep = async ms => {
      s.now += ms;
      if (s.gate.exists && s.gate.approval === null) s.gate.approval = { by: "alex", at: new Date(s.now).toISOString(), digest: "scope-1", basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
      else if (s.gate.approval !== null && s.gate.result === null) s.gate.result = { run: 3300, head: M, check: "failed", level: "full", receipt: "receipt-1", worktree: "/w", coverage: "deploy" };
    };
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "check-failed" });
    expect(outcome.ok === false && outcome.message).toBe("The deploy check of aaaaaaa failed (run 3300): its check reads failed. Nothing was deployed, tagged or published; Toolroll here is unchanged. Fix it on main, merge a release pull request for 0.9.119 again, then run `toolroll release 0.9.119 --new`.");
  });

  test("a branch journal and a version journal never stand in for each other", async () => {
    const dir = stateDir();
    const { adapters } = world();
    expect(mainJournalFile(dir, "0.9.119")).not.toBe(journalFile(dir, "release-0.9.119"));
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    // The branch command never reads the version's journal: it starts its own (and stops on its own rules).
    expect(readJournal(journalFile(dir, "release-0.9.119"))).toBeNull();
  });
});

describe("release-main helpers", () => {
  test("bumpVersion changes exactly the version spans", () => {
    const manifest = `{\n  "name": "toolroll",\n  "version": "0.9.118",\n  "scripts": { "x": "version 0.9.118" }\n}\n`;
    expect(bumpVersion("package.json", manifest, "0.9.118", "0.9.119")).toBe(manifest.replace(`"version": "0.9.118"`, `"version": "0.9.119"`));
    const lock = `{\n  "name": "toolroll",\n  "version": "0.9.118",\n  "lockfileVersion": 3,\n  "packages": {\n    "": {\n      "name": "toolroll",\n      "version": "0.9.118"\n    },\n    "node_modules/x": { "version": "0.9.118" }\n  }\n}\n`;
    const bumped = bumpVersion("package-lock.json", lock, "0.9.118", "0.9.119")!;
    expect(bumped.match(/0\.9\.119/g)).toHaveLength(2);
    expect(bumped).toContain(`"node_modules/x": { "version": "0.9.118" }`);
    for (const [file, text] of [
      ["package.json", `{ "version": "0.9.118", "version": "0.9.118" }`],
      ["package.json", `{ "dependencies": { "version": "0.9.118" }, "version": "0.9.118" }`],
      ["package.json", `{ "version": "0.9.117" }`],
      ["package-lock.json", `{ "version": "0.9.118", "packages": { "": { "version": "0.9.117" } } }`],
    ] as const) expect(bumpVersion(file, text, "0.9.118", "0.9.119")).toBeNull();
    expect(bumpVersion("package.json", `{ "version": "0.9.118" }`, "0.9.118", "0.9.119\"$(id)")).toBeNull();
  });

  test("firstParentAfter walks main's first parents only", () => {
    const parents = new Map<string, string[]>([[LATER, [M, OTHER]], [M, [PARENT]], [PARENT, []], [OTHER, [M]]]);
    expect(firstParentAfter(LATER, M, parents)).toEqual([LATER]);
    expect(firstParentAfter(M, M, parents)).toEqual([]);
    // Reached only through a second parent: not on main's first-parent history.
    expect(firstParentAfter(LATER, OTHER, parents)).toBeNull();
    expect(firstParentAfter(LATER, HEAD, parents)).toBeNull();
  });

  test("sameRelease names every way a proof differs", () => {
    expect(sameRelease(PROOF, PROOF)).toBeNull();
    for (const changed of [{ sha: OTHER }, { tree: OTHER }, { pr: 521 }, { head: OTHER }, { branch: "release-x" }]) expect(sameRelease(PROOF, { ...PROOF, ...changed })).not.toBeNull();
  });

  test("changelogWith puts the entry before the newest release; harnessChanges names CI's rules and the harness", () => {
    expect(changelogWith("# Changelog\n\n## 0.9.118 — x\n", "0.9.119", "- A.", "2026-11-25")).toBe("# Changelog\n\n## 0.9.119 — 2026-11-25\n\n- A.\n\n## 0.9.118 — x\n");
    expect(changelogWith("## Unreleased\n\n", "0.9.119", "- A.", "2026-11-25")).toBe("## Unreleased\n\n## 0.9.119 — 2026-11-25\n\n- A.\n\n");
    expect(changelogWith("## Unreleased\r\n### Fixed\r\n- A.", "0.9.119", "New theme.", "2026-11-25"))
      .toBe("## 0.9.119 — 2026-11-25\n\nNew theme.\n\n### Fixed\n- A.\n\n");
    expect(harnessChanges(["src/serve.ts", ".github/workflows/ci.yml", "scripts/release-check.mjs", "vitest.config.ts", "docs/x.md", "scripts/browser-build.mjs"]))
      .toEqual([".github/workflows/ci.yml", "scripts/release-check.mjs", "vitest.config.ts", "scripts/browser-build.mjs"]);
  });
});

describe("a release from main's sealed purpose", () => {
  const base = { version: 1, repo: "/rv", packageVersion: "0.9.119", branch: "release-0.9.119", pr: 520, base: "main", approvedSha: M, approvedTree: TREE, grant: { id: 1, digest: "g" }, access: "unsandboxed" } as const;
  test("names its check, and only a main release does", () => {
    expect(readReleaseCheckPurpose({ ...base, purpose: "main-release", check: "deploy" }).ok).toBe(true);
    expect(readReleaseCheckPurpose({ ...base, purpose: "main-release" }).ok).toBe(false);
    expect(readReleaseCheckPurpose({ ...base, purpose: "release-check", check: "deploy" }).ok).toBe(false);
    expect(purposeCheckMode({ ...base, purpose: "main-release", check: "deploy" })).toBe("deploy");
    expect(purposeCheckMode({ ...base, purpose: "main-release", check: "full" })).toBe("full");
    expect(purposeCheckMode({ ...base, purpose: "release-check" })).toBe("full");
    expect(purposeCheckMode(null)).toBeNull();
  });
});

describe("the coordinator's own build", () => {
  test("refuses a database another build's schema wrote: a candidate's checkout never migrates the live one", () => {
    const dir = stateDir();
    expect(liveSchemaProblem(join(dir, "none.db"))).toBeNull();
    const file = join(dir, "orders.db");
    openStore(file).close();
    expect(liveSchemaProblem(file)).toBeNull();
    const db = new DatabaseSync(file);
    db.exec(`UPDATE schema_version SET version = ${SCHEMA_VERSION - 8}`);
    db.close();
    expect(liveSchemaProblem(file)).toMatch(/upgrade the live database under the running services\. Nothing was changed/);
  });
});

describe("GitHub as a release from main reads it (release-adapters.ts mainReads)", () => {
  const REPO = "ap9000/toolroll";
  /** gh api answers by path; anything else fails, as a missing read would. */
  const ghWith = (answers: Record<string, unknown>, calls: string[] = []): Exec => async (_gh, args) => {
    if (args.includes("--jq")) {
      const path = args.find(one => one.startsWith("repos/"))!;
      calls.push(path);
      if (path.endsWith("git/ref/heads/main")) return { code: 0, stdout: `commit ${LATER}\n`, stderr: "" };
      return { code: 1, stdout: "", stderr: "HTTP 404" };
    }
    const path = args.at(-1)!;
    calls.push(path);
    return path in answers ? { code: 0, stdout: JSON.stringify(answers[path]), stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 404: Not Found" };
  };
  const pr = (number: number, fields: Record<string, unknown>, own = true) => ({ number, state: "closed", merged_at: null, merge_commit_sha: null,
    base: { ref: "main", repo: { full_name: REPO } }, head: { ref: "release-0.9.119", sha: HEAD, repo: { full_name: own ? REPO : "someone/toolroll" } }, ...fields });

  test("the Mac skips need a version-only diff on the tested head before filing, deployment and tagging", async () => {
    const root = `repos/${REPO}`, oldTree = "8".repeat(40);
    const manifest = (version: string) => ({ version, scripts: { test: "vitest" }, dependencies: { x: "1" } });
    const lock = (version: string) => ({ version, packages: { "": { version }, "node_modules/x": { version: "1" } } });
    const fixture = () => {
      const answers: Record<string, unknown> = {};
      const entry = (path: string, value: unknown) => {
        const bytes = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
        const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        answers[`${root}/git/blobs/${sha}`] = { sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") };
        return { path, type: "blob", mode: "100644", sha };
      };
      const files = (version: string) => [entry("package.json", manifest(version)), entry("package-lock.json", lock(version)), entry("CHANGELOG.md", version)];
      const before = files("1.0.0"), after = files("1.0.1");
      const pull = { ...pr(PROOF.pr, { merge_commit_sha: M }), merged: true, base: { sha: LATER, ref: "main", repo: { full_name: REPO } } };
      const squash = { sha: M, parents: [{ sha: PARENT }] };
      const compare = { base_commit: { sha: PARENT }, merge_base_commit: { sha: PARENT } };
      const listing = { sha: TREE, truncated: false, tree: after };
      Object.assign(answers, {
        [`${root}/pulls/${PROOF.pr}`]: pull,
        [`${root}/git/commits/${M}`]: squash,
        [`${root}/compare/${PARENT}...${HEAD}?per_page=1`]: compare,
        [`${root}/git/commits/${PARENT}`]: { sha: PARENT, tree: { sha: oldTree } },
        [`${root}/git/commits/${HEAD}`]: { sha: HEAD, tree: { sha: TREE } },
        [`${root}/git/trees/${oldTree}`]: { sha: oldTree, truncated: false, tree: before },
        [`${root}/git/trees/${TREE}`]: listing,
      });
      const page = "per_page=100&page=1";
      const repository = { full_name: REPO };
      const run = { id: 80, head_sha: PARENT, head_branch: "main", event: "push", path: ".github/workflows/main-push.yml",
        repository, head_repository: repository, status: "completed", run_attempt: 1 };
      const mac = "node 24 · macos-latest";
      const job = { id: 81, run_id: run.id, head_sha: PARENT, name: "main · full CI / " + mac, status: "completed", conclusion: "success" };
      const baseRuns = `${root}/actions/runs?head_sha=${PARENT}&${page}`;
      const jobs = { total_count: 1, jobs: [job] };
      answers[baseRuns] = { total_count: 1, workflow_runs: [run] };
      answers[`${root}/actions/runs/80/attempts/1/jobs?${page}`] = jobs;
      const throughPull = () => {
        delete answers[baseRuns];
        const branch = "earlier", number = 519, head = { sha: OTHER, ref: branch, repo: repository };
        const earlier = pr(number, { head, merged_at: "2026-11-24T10:00:00Z", merge_commit_sha: PARENT });
        answers[`${root}/git/commits/${PARENT}`] = { sha: PARENT, tree: { sha: oldTree }, parents: [{ sha: LATER }] };
        answers[`${root}/git/commits/${OTHER}`] = { sha: OTHER, tree: { sha: oldTree } };
        answers[`${root}/commits/${PARENT}/pulls?${page}`] = [earlier];
        answers[`${root}/compare/${OTHER}...${PARENT}`] = { base_commit: head, ahead_by: 1, merge_base_commit: { sha: LATER }, commits: [{ sha: PARENT }] };
        answers[`${root}/pulls?state=all&head=ap9000%3Aearlier&${page}`] = [earlier];
        answers[`${root}/issues/${number}/timeline?${page}`] = [];
        answers[`${root}/actions/runs?head_sha=${OTHER}&${page}`] = { total_count: 1, workflow_runs: [
          { ...run, head_sha: OTHER, head_branch: branch, event: "pull_request", path: ".github/workflows/ci.yml", pull_requests: [] },
        ] };
        Object.assign(job, { name: mac, head_sha: OTHER, completed_at: "2026-11-24T09:00:00Z" });
      };
      const { s, adapters } = world();
      s.firstParent = [{ ok: true, after: [LATER] }];
      for (const check of s.headChecks) check.workflow = 1;
      s.headChecks.push(...["engine · darwin-arm64", "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/5"]
        .map((name, i): CheckRun => ({ id: 70 + i, name, app: "github-actions", suite: 1, workflow: 1, workflowPath: ".github/workflows/ci.yml", status: "completed", conclusion: "skipped" })));
      const reads: string[] = [];
      const api = githubJson(ghWith(answers, reads), "/usr/bin/gh");
      adapters.github.releaseFiles = (...args) => readReleaseFiles(api, ...args);
      return { s, adapters, answers, before, after, entry, listing, squash, pull, compare, api, reads, baseRuns, job, jobs, throughPull };
    };
    const good = fixture();
    expect(await runRelease(options(stateDir()), good.adapters)).toMatchObject({ ok: true });
    expect(good.s.tags.get("v0.9.119")).toBe(M);
    const dynamic = fixture();
    dynamic.s.headChecks.find(check => check.id === 71)!.name = "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/${{ matrix.total }}";
    expect(await runRelease(options(stateDir()), dynamic.adapters)).toMatchObject({ ok: true });
    expect(dynamic.s.tags.get("v0.9.119")).toBe(M);
    const rerun = fixture();
    rerun.s.headChecks.push(...rerun.s.headChecks.filter(run => run.conclusion === "skipped")
      .map(run => ({ ...run, id: run.id! + 10, conclusion: "success" })));
    expect(await runRelease(options(stateDir()), rerun.adapters)).toMatchObject({ ok: true });
    expect(rerun.reads).toEqual([]);

    const open = fixture();
    open.throughPull();
    Object.assign(open.pull, { state: "open", merged: false, merge_commit_sha: null });
    open.pull.base.sha = PARENT;
    expect(await readReleaseFiles(open.api, REPO, PROOF.pr, HEAD, null)).toEqual({ only: true, base: PARENT, head: HEAD, pr: PROOF.pr });
    open.pull.base.sha = LATER;
    open.answers[`${root}/compare/${LATER}...${HEAD}?per_page=1`] = { ...open.compare, base_commit: { sha: LATER } };
    expect(await readReleaseFiles(open.api, REPO, PROOF.pr, HEAD, null)).toMatchObject({ only: false });

    const refusals: Record<string, (f: ReturnType<typeof fixture>) => void> = {
      "no Mac proof": f => { delete f.answers[f.baseRuns]; },
      "skipped Mac check": f => { f.throughPull(); f.job.conclusion = "skipped"; },
      "failed Mac check": f => { f.job.conclusion = "failure"; },
      "missing Mac check": f => { f.jobs.total_count = 0; f.jobs.jobs = []; },
      "two parents": f => { f.squash.parents.push({ sha: OTHER }); },
      "fork": f => { f.pull.head.repo.full_name = "someone/toolroll"; },
      "non-main base": f => { f.pull.base.ref = "other"; },
      "tampered blob": f => {
        const blob = f.answers[`${root}/git/blobs/${f.after[0]!.sha}`] as { content: string };
        blob.content = Buffer.from(JSON.stringify(manifest("1.0.2"))).toString("base64");
      },
      "unknown base": f => { f.squash.parents = []; },
      "wrong merge base": f => { f.compare.merge_base_commit.sha = OTHER; },
      "wrong PR head": f => { f.pull.head.sha = OTHER; },
      "missing head": f => { delete f.answers[`${root}/git/commits/${HEAD}`]; },
      "missing base": f => { delete f.answers[`${root}/git/commits/${PARENT}`]; },
      "truncated diff": f => { f.listing.truncated = true; },
      "missing blob": f => { delete f.answers[`${root}/git/blobs/${f.before[1]!.sha}`]; },
      "invalid JSON": f => { f.after[0] = f.entry("package.json", "{"); },
      "duplicate key": f => { f.after[0] = f.entry("package.json", JSON.stringify(manifest("1.0.1")).replace("{", '{"scripts":{},')); },
      "formatting alone": f => { f.listing.tree = [f.entry("package.json", JSON.stringify(manifest("1.0.0"), null, 2)), ...f.before.slice(1)]; },
      "script": f => { f.after[0] = f.entry("package.json", { ...manifest("1.0.1"), scripts: { test: "other" } }); },
      "dependency": f => { f.after[0] = f.entry("package.json", { ...manifest("1.0.1"), dependencies: { x: "2" } }); },
      "invalid root version": f => { const changed = lock("1.0.1"); f.after[1] = f.entry("package-lock.json", { ...changed, packages: { ...changed.packages, "": { version: {} } } }); },
      "locked dependency": f => { const changed = lock("1.0.1"); changed.packages["node_modules/x"].version = "2"; f.after[1] = f.entry("package-lock.json", changed); },
      "addition": f => { f.before.pop(); },
      "deletion": f => { f.after.pop(); },
      "rename": f => { f.after[2]!.path = "notes.md"; },
      "mode": f => { f.after[0]!.mode = "100755"; },
      "symlink": f => { f.after[2]!.mode = "120000"; },
      "extra code": f => { f.before.push(f.entry("index.js", "a")); f.after.push(f.entry("index.js", "b")); },
      "empty": f => { f.listing.tree = f.before; },
      "changelog only": f => { f.listing.tree = [...f.before.slice(0, 2), f.after[2]!]; },
      "docs only": f => { f.before[2]!.path = f.after[2]!.path = "README.md"; f.listing.tree = [...f.before.slice(0, 2), f.after[2]!]; },
      "web only": f => { f.before[2]!.path = f.after[2]!.path = "src"; f.before[2]!.type = f.after[2]!.type = "tree"; f.listing.tree = [...f.before.slice(0, 2), f.after[2]!]; },
      "read throws": f => { f.adapters.github.releaseFiles = async () => { throw new Error("unavailable"); }; },
    };
    for (const [name, spoil] of Object.entries(refusals)) {
      const f = fixture();
      spoil(f);
      const result = await runRelease(options(stateDir()), f.adapters);
      expect(result, name).toMatchObject({ ok: false, reason: "ci-failed", message: expect.stringMatching(/skipped: a release needs it run on this exact commit\)\. .+/) });
      if (name.includes("Mac")) expect(result, name).toMatchObject({ message: expect.stringContaining("Run the Mac jobs. fffffff hasn't passed node 24 · macos-latest") });
      expect(f.s.filed, name).toHaveLength(0);
    }
    for (const step of ["deploy", "tag"]) {
      const f = fixture();
      const prove = f.adapters.github.main!.prove.bind(f.adapters.github.main);
      f.adapters.github.main!.prove = async (...args) => {
        if (f.s.calls.includes(step === "deploy" ? "complete" : "switchLinks")) f.listing.truncated = true;
        return prove(...args);
      };
      expect(await runRelease(options(stateDir()), f.adapters)).toMatchObject({ ok: false, reason: "ci-failed", step });
      expect(f.s.tags.size).toBe(0);
    }
  });

  const history = `repos/${REPO}/pulls?state=all&head=${encodeURIComponent(REPO.split("/")[0] + ":" + PROOF.branch)}&per_page=100`;
  const used = /release-0\.9\.119 already had a pull request.*next version number/i;

  test("release prepare --notes publishes pending changes and required actions once under the new version", async () => {
    const action = "- **Homebrew users: run `brew upgrade` once.** Keep your settings\n  when you switch.";
    const previous = "## 0.9.118 — 2026-11-24\n\n### Fixed\n- Earlier fix.\n";
    const sections = [
      ["New", "- **Quick search.** Find tasks.", "- **Recent tasks.** Reopen a task."],
      ["Changed", "- **Faster startup.**", "- Clearer status."],
      ["Fixed", "- **Restored drafts.**", "- Faster loading."],
      ["Action needed", action, "- Restart the app."],
    ] as const;
    const draft = sections.map(([name, pending]) => `### ${name}\n${pending}`).join("\n\n");
    const notes = sections.map(([name, , added]) => `### ${name}\n${added}`).join("\n\n");
    const cwd = stateDir();
    writeFileSync(join(cwd, "notes.md"), `Better navigation.\n\n${notes}`);
    const version = "0.9.118";
    const files = new Map([
      ["package.json", JSON.stringify({ version })],
      ["package-lock.json", JSON.stringify({ version, packages: { "": { version } } })],
      ["CHANGELOG.md", `# Changelog\n\n## Unreleased\n\nEasier upgrades.\n\n${draft}\n\n${previous}`],
    ]);
    const read = ghWith({ [history]: [], [`repos/${REPO}/git/commits/${LATER}`]: { tree: { sha: TREE } } });
    const blobs: string[] = [];
    const run: Exec = async (gh, args, options) => {
      const path = args.find(arg => arg.startsWith("repos/"));
      const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
      if (args[0] === "pr") return ok(`https://github.com/${REPO}/pull/520`);
      if (args.includes("POST")) {
        if (path?.endsWith("/git/blobs")) blobs.push(JSON.parse(options!.input!).content);
        return ok(JSON.stringify({ sha: HEAD }));
      }
      for (const [file, content] of files) {
        if (path === `repos/${REPO}/contents/${file}?ref=${LATER}`) return ok(file);
        if (path === `repos/${REPO}/git/blobs/${file}`) return ok(JSON.stringify({ encoding: "base64", content: Buffer.from(content).toString("base64") }));
      }
      return read(gh, args, options);
    };
    const lines: string[] = [];
    const code = await runReleaseCommand(["prepare", "0.9.119", "--notes", "notes.md"], line => lines.push(line), {
      cwd, prepare: input => prepareRelease(run, "/usr/bin/gh", { ...input, repo: REPO, date: "2026-11-25" }),
    });
    expect(code, lines.join("\n")).toBe(0);
    const next = blobs.find(text => text.startsWith("# Changelog"))!;
    expect(changelog(next)).toEqual([]);
    expect(next).not.toContain("## Unreleased");
    expect(next).toMatch(/^# Changelog\n\n## 0\.9\.119 — 2026-11-25\n/);
    expect(next.endsWith(previous)).toBe(true);

    const workflow = readFileSync(".github/workflows/publish.yml", "utf8");
    const program = /awk -v v="\$version" '([^']+)' CHANGELOG.md > release-notes.md/.exec(workflow)![1]!;
    const published = execFileSync("awk", ["-v", "v=0.9.119", program], { input: next, encoding: "utf8" });
    const merged = sections.map(([name, pending, added]) => `### ${name}\n${pending}\n${added}`).join("\n\n");
    expect(published.trim()).toBe(`Better navigation.\n\nEasier upgrades.\n\n${merged}`);
  });

  test.each(["closed", "open"])("prepare refuses an already used branch (%s) before writing anything", async state => {
    const calls: string[] = [];
    const run = ghWith({ [history]: [pr(519, { state })] }, calls);
    const answer = await prepareRelease(run, "/usr/bin/gh", { repo: REPO, version: "0.9.119", notes: null, date: "2026-11-25" });
    expect(answer).toMatchObject({ ok: false, why: expect.stringMatching(used) });
    expect(calls).toEqual([history]);
  });

  test.each(["open", "merged", "closed"])("release preflight stops on a used branch before recommending a merge or filing (%s)", async state => {
    const { s, adapters } = world();
    const rows = [pr(519, {})];
    if (state !== "closed") rows.push(pr(520, state === "open" ? { state } : { merged_at: "2026-11-25T09:00:00Z", merge_commit_sha: M }));
    adapters.github.main = mainReads(ghWith({ [history]: rows }), "/usr/bin/gh");
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason: "version", message: expect.stringMatching(used) });
    expect(s.calls).toEqual([]);
  });

  test("a branch release also stops before acting on the second pull request", async () => {
    const { adapters } = world();
    adapters.github.main = mainReads(ghWith({ [history]: [pr(519, {}), pr(520, { state: "open" })] }), "/usr/bin/gh");
    adapters.repo.remoteHead = async () => HEAD;
    adapters.github.pullRequest = async () => ({ number: 520, state: "open", head: HEAD, base: "main", mergeCommit: null });
    expect(await runRelease({ branch: PROOF.branch, checkout: "/rv", stateDir: stateDir() }, adapters))
      .toMatchObject({ ok: false, step: "preflight", reason: "version", message: expect.stringMatching(used) });
  });

  test("a branch release rechecks the branch history before merging", async () => {
    const { s, adapters } = branchWorld();
    const rows = [pr(s.pr.number, { state: "open" })];
    adapters.github.main = mainReads(ghWith({ [history]: rows }), "/usr/bin/gh");
    const { toolroll } = adapters;
    adapters.toolroll = { ...toolroll, deploy: async input => {
      rows.push(pr(521, {}));
      return toolroll.deploy(input);
    } };
    expect(await runRelease({ branch: PROOF.branch, checkout: "/rv", stateDir: stateDir() }, adapters))
      .toMatchObject({ ok: false, step: "merge", reason: "version", message: expect.stringMatching(used) });
    expect(s.calls).not.toContain("merge");
  });

  test("the release pull request: this repository's sole branch PR into main, ignoring forks", async () => {
    const reads = mainReads(ghWith({ [history]: [pr(9, { merged_at: "2026-11-25T10:00:00Z", merge_commit_sha: OTHER }, false), pr(520, { merged_at: "2026-11-25T09:00:00Z", merge_commit_sha: M })] }), "/usr/bin/gh");
    expect(await reads.pull(REPO, "0.9.119")).toEqual({ kind: "merged", pr: 520, sha: M });
    const open = mainReads(ghWith({ [history]: [pr(521, { state: "open" })] }), "/usr/bin/gh");
    expect(await open.pull(REPO, "0.9.119")).toEqual({ kind: "open", pr: 521, head: HEAD });
    expect(await mainReads(ghWith({ [history]: [] }), "/usr/bin/gh").pull(REPO, "0.9.119")).toEqual({ kind: "none" });
    for (const rows of [[pr(522, { state: "open", base: { ref: "other", repo: { full_name: REPO } } })], Array(100).fill(pr(9, {}, false))]) {
      expect(await mainReads(ghWith({ [history]: rows }), "/usr/bin/gh").pull(REPO, "0.9.119")).toEqual({ kind: "used" });
    }
  });

  test("first-parent membership from main's head as GitHub has it; a commit only a second parent reaches, or none, isn't on main", async () => {
    const list = `repos/${REPO}/commits?sha=${LATER}&per_page=100&page=1`;
    const commits = [{ sha: LATER, parents: [{ sha: M }, { sha: OTHER }] }, { sha: OTHER, parents: [{ sha: PARENT }] }, { sha: M, parents: [{ sha: PARENT }] }, { sha: PARENT, parents: [] }];
    const reads = mainReads(ghWith({ [list]: commits }), "/usr/bin/gh");
    expect(await reads.firstParent(REPO, M)).toEqual({ ok: true, after: [LATER] });
    expect(await reads.firstParent(REPO, OTHER)).toMatchObject({ ok: false });
  });

  test("the proof is publish.yml's own function, with every required check and its workflow", async () => {
    const asked: unknown[] = [];
    const reads = mainReads(ghWith({}), "/usr/bin/gh", async () => ({ proveRelease: async input => { asked.push(input); return { ok: true, pr: 520, head: HEAD, branch: "release-0.9.119", tree: TREE }; } }));
    expect(await reads.prove(REPO, M)).toEqual({ ok: true, sha: M, tree: TREE, pr: 520, head: HEAD, branch: "release-0.9.119" });
    expect(asked).toEqual([{ repo: REPO, sha: M, required: { ...REQUIRED_PR_CHECKS_WORKFLOW } }]);
  });

  test("its GitHub reader reads only repos/<owner>/<name>/… paths", async () => {
    const read = githubJson(ghWith({}), "/usr/bin/gh");
    await expect(read("user/repos")).rejects.toThrow(/not a GitHub read/);
    await expect(read(`repos/${REPO}/../x`)).rejects.toThrow(/not a GitHub read/);
  });

  test("its GitHub reader allows the proof's compare of two commits, or a tag and a commit, and no other dots", async () => {
    const compare = `repos/${REPO}/compare/${HEAD}...${M}`, since = `repos/${REPO}/compare/v0.9.128...${M}?per_page=100`;
    const read = githubJson(ghWith({ [compare]: { status: "ahead" }, [since]: { files: [] } }), "/usr/bin/gh");
    await expect(read(compare)).resolves.toEqual({ status: "ahead" });
    await expect(read(since)).resolves.toEqual({ files: [] });
    await expect(read(`repos/${REPO}/compare/${HEAD}...${M}/../x`)).rejects.toThrow(/not a GitHub read/);
    await expect(read(`repos/${REPO}/compare/main...${M}`)).rejects.toThrow(/not a GitHub read/);
    await expect(read(`repos/${REPO}/contents/a...b`)).rejects.toThrow(/not a GitHub read/);
  });
});
