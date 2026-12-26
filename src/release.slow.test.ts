import * as autoApproval from "../test/auto-approve-world.js";
import { holdApprovalForCi, liftCiHold } from "./release-auto.js";
import { retriedInside } from "./check-failure.js";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { checkAttemptOf, openStore, recordCheckAttempt, recordReleaseStep, releaseProgressFor } from "./store.js";
import { recordRunCheckLevel } from "./check-levels.js";
import { assignmentBrief, assignmentOf } from "./assignment.js";
import { diagnoseTaskDispatch } from "./dispatch.js";
import { storeEvidence } from "./evidence.js";
import { settleReleaseChecks } from "./nightly-check.js";
import { adjudicate } from "./proof.js";
import { effectiveCheckFacts, sealVerificationReceipt } from "./verification-evidence.js";
import { gateStateOf, storeReleaseAdapter } from "./release-adapters.js";
import { ADVISORY_PR_CHECKS, checksVerdict, gateTaskId, journalFile, ownerApproval, needsReleaseFiles, prChecksVerdict, PROGRESS_MS, readJournal, writeJournal, PROTECTION_MINIMUM_CHECKS, PROTECTION_REPORT_ONLY_CHECKS, REQUIRED_PR_CHECKS, REQUIRED_PR_CHECKS_WORKFLOW, RELEASE_TAG_CHECKS, runRelease, transientNetworkError, type CheckRun, type GateState, type ReleaseAdapters, type ReleaseJournal } from "./release.js";
import { SHA, MERGE, TREE, OTHER, OLD, NEW, DIGEST, RECEIPT, T0, passing, tagPassing, MUTATIONS, world, stateDir, options, NEXT, TREE2, DIGEST2, releaseWorld, moveTo, type World } from "../test/release-world.js";

const state = <T>(s: T): T => s;

/** Homebrew after publication (pipeline-speed.md, P1): the release run publishes and leaves Homebrew in `expected`;
 * a later run that finishes it (waiting within the limit) leaves it there too, still published and never merged. */
async function expectHomebrew(adapters: Parameters<typeof runRelease>[1], expected: "pending" | "failed", extra: Partial<Parameters<typeof runRelease>[0]> = {}) {
  const dir = stateDir();
  for (let run = 0; run < 2; run++) {
    const outcome = await runRelease(options(dir, extra), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "homebrew", published: expect.anything(), homebrew: { state: expected, merged: false } } });
  }
}

describe("toolroll release", () => {
  test("runs from the gated commit to Homebrew, each change once, in order, in a private journal", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: true });
    expect(s.calls).toEqual(["fileGate", "complete", "deploy", "switchLinks", "merge", "deleteBranch", "createTag", "propose", "brewMerge"]);
    expect([...s.links.values()]).toEqual([`${NEW}/bin.js`, `${NEW}/bin.js`]);
    const file = journalFile(dir, "toolroll/simplify-release");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readJournal(file)).toMatchObject({
      step: "done", candidate: { sha: SHA, tree: TREE }, packageVersion: "0.9.52", tag: "v0.9.52", pr: 170,
      task: { id: gateTaskId("0.9.52", SHA), scopeDigest: DIGEST }, approval: { by: "alex" }, check: { run: 2757, receipt: RECEIPT },
      deploy: { runtime: NEW }, merge: { sha: MERGE, tree: TREE }, tagged: { sha: MERGE }, homebrew: { pr: 12, merged: true }, stopped: null,
    });
    expect(s.tags.get("v0.9.52")).toBe(MERGE);
    // Nothing but the journal itself is left in the folder.
    expect(readdirSync(join(dir, "releases"))).toEqual(["toolroll_simplify-release.json"]);
    // Finished is finished: running it again changes nothing.
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls).toHaveLength(9);
  });

  test("records each step's start, end and outcome (v146) in order, and a stop where it happened", async () => {
    const store = openStore(":memory:");
    try {
      const { adapters } = world();
      const outcome = await runRelease(options(stateDir()), { ...adapters, progress: entry => recordReleaseStep(store, entry) });
      expect(outcome).toMatchObject({ ok: true });
      const progress = releaseProgressFor(store, gateTaskId("0.9.52", SHA))!;
      expect(progress).toMatchObject({ tag: "v0.9.52", version: "0.9.52", pr: 170, stopped: null });
      expect(progress.steps.map(one => one.step)).toEqual(["gate", "approval", "check", "complete", "quiet", "deploy", "link", "ci", "merge", "tree", "tag", "publish", "homebrew"]);
      expect(progress.steps.every(one => one.state === "done" && one.endedAt !== null && one.endedAt >= one.startedAt)).toBe(true);

      const failed = world();
      failed.s.onSleep = [one => {
        if (one.gate.approval === null) one.gate.approval = { by: "alex", at: "2026-10-08T09:00:00.000Z", digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
        else one.gate.result = { run: 2757, head: SHA, check: "failed", level: "full", receipt: RECEIPT, worktree: "/w" };
      }];
      const other = openStore(":memory:");
      try {
        expect(await runRelease(options(stateDir()), { ...failed.adapters, progress: entry => recordReleaseStep(other, entry) })).toMatchObject({ ok: false, step: "check" });
        const stopped = releaseProgressFor(other, gateTaskId("0.9.52", SHA))!;
        expect(stopped.steps.find(one => one.step === "approval")).toMatchObject({ state: "done" });
        expect(stopped.stopped).toMatchObject({ step: "check" });
        expect(stopped.stopped!.message).not.toBe("");
      } finally { other.close(); }
    } finally { store.close(); }
  });

  test("a progress record that fails on every write never changes the release", async () => {
    const plain = world(), broken = world();
    const a = await runRelease(options(stateDir()), plain.adapters);
    const b = await runRelease(options(stateDir()), { ...broken.adapters, progress: () => { throw new Error("database is locked"); } });
    expect(b.ok).toBe(a.ok);
    expect(broken.s.calls).toEqual(plain.s.calls);
    expect(b.ok && a.ok && { ...b.journal, id: "", createdAt: "", updatedAt: "" }).toEqual(a.ok && { ...a.journal, id: "", createdAt: "", updatedAt: "" });
  });

  test.each(MUTATIONS)("a crash right after %s landed resumes without doing it twice", async mutation => {
    const dir = stateDir();
    const { s, adapters } = world({ crashAfter: mutation });
    const first = await runRelease(options(dir), adapters);
    expect(first).toMatchObject({ ok: false, reason: "error", resume: "toolroll release toolroll/simplify-release --repo /rv" });
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))?.stopped).toMatchObject({ reason: "error", message: `lost the answer to ${mutation}` });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    for (const name of MUTATIONS) expect(s.calls.filter(one => one === name), name).toHaveLength(1);
  });

  test.each(["merge", "tag", "publish"] as const)("resumes %s from only the durable intent after a hard crash", async step => {
    const dir = stateDir(), file = journalFile(dir, "toolroll/simplify-release");
    const { s, adapters } = world();
    let snapshot: ReleaseJournal | null = null;
    const crash = () => {
      const saved = readJournal(file);
      if (snapshot !== null || saved?.step !== step) return;
      snapshot = saved;
      expect(snapshot.intents[step]).toBeDefined();
      throw new Error("process died before journal save");
    };
    if (step === "merge") {
      const merge = adapters.github.merge;
      adapters.github.merge = async (...args) => { const result = await merge(...args); crash(); return result; };
    } else if (step === "tag") {
      const tag = adapters.github.createTag;
      adapters.github.createTag = async (...args) => { await tag(...args); crash(); };
    } else {
      const published = adapters.registry.published;
      adapters.registry.published = async (...args) => { const result = await published(...args); crash(); return result; };
    }
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step, reason: "error" });
    // A hard kill cannot save the catch block's stop; restore exactly the last durable bytes.
    expect(snapshot).not.toBeNull();
    writeJournal(file, snapshot!);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    for (const mutation of MUTATIONS) expect(s.calls.filter(one => one === mutation), mutation).toHaveLength(1);
    expect(s.branchHead).toBeNull();
  });

  describe("the approval is the owner's", () => {
    const gate = (approval: GateState["approval"]): GateState => ({ exists: true, candidate: SHA, scopeDigest: DIGEST, approval, result: null, failed: null, completion: null });
    const at = "2026-10-08T09:00:00.000Z";

    test("a person's yes to these exact bytes, by password or chat, and nothing else", () => {
      const person = { ok: true as const, method: "password-now" };
      expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "password", role: "approver", active: true, person }), DIGEST)).toEqual({ ok: true, by: "alex", at });
      expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "chat", role: "approver", active: true, person: { ok: true, method: "chat" } }), DIGEST)).toMatchObject({ ok: true });
      expect(ownerApproval(gate(null), DIGEST)).toMatchObject({ ok: false, why: "not approved yet" });
      expect(ownerApproval(gate({ by: "alex", at, digest: "older", basis: "password", role: "approver", active: true, person }), DIGEST)).toMatchObject({ ok: false });
      expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "mode", role: "approver", active: true, person }), DIGEST)).toMatchObject({ ok: false, why: "approved by mode, not by a person" });
      expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "lead", role: "approver", active: true, person }), DIGEST)).toMatchObject({ ok: false, why: "approved by the lead, not by a person" });
      for (const by of ["Maya (AI)", "mode overnight", "lead:alex", "routine"]) expect(ownerApproval(gate({ by, at, digest: DIGEST, basis: "password", role: "approver", active: true, person }), DIGEST), by).toMatchObject({ ok: false });
      // Approval policy: the owner's own name on a `password` seal is not enough — the plane's proof decides.
      expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "password", role: "approver", active: true }), DIGEST)).toMatchObject({ ok: false, why: expect.stringContaining("update it first") });
      expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: false, why: "approved by the lead, not by a person" } }), DIGEST)).toMatchObject({ ok: false, why: "approved by the lead, not by a person" });
      for (const method of ["lead-token", "remote-token", "bogus"]) expect(ownerApproval(gate({ by: "alex", at, digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method } }), DIGEST), method).toMatchObject({ ok: false });
    });

    test("a mode's approval stops the release before any check counts", async () => {
      const dir = stateDir();
      const { s, adapters } = world();
      s.onSleep = [state => { state.gate.approval = { by: "alex", at, digest: DIGEST, basis: "mode", role: "approver", active: true }; }];
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "approval", reason: "approval" });
      expect(s.calls).toEqual(["fileGate"]);
    });

    test("waiting for the approval has a time limit, and a rerun keeps waiting where it stopped", async () => {
      const dir = stateDir();
      const { s, adapters } = world();
      const person = s.onSleep[0]!;
      s.onSleep = [];
      expect(await runRelease(options(dir, { limits: { approval: 30 } }), adapters)).toMatchObject({ ok: false, step: "approval", reason: "timeout", message: expect.stringContaining("after 30 minutes") });
      expect(s.now - T0).toBeGreaterThanOrEqual(30 * 60_000);
      s.onSleep = [person];
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
      expect(s.calls.filter(one => one === "fileGate")).toHaveLength(1);
    });
  });

  test("a failed check stops the release, stays as it is, and is never rerun or completed", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    s.onSleep = [state => {
      if (state.gate.approval === null) state.gate.approval = { by: "alex", at: "2026-10-08T09:00:00.000Z", digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
      else state.gate.result = { run: 2757, head: SHA, check: "failed", level: "full", receipt: RECEIPT, worktree: "/w" };
    }];
    for (let i = 0; i < 2; i += 1) expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "check", reason: "check-failed" });
    expect(s.calls).toEqual(["fileGate"]);
  });

  test("a prepared candidate built as a commit of its own with exactly the candidate's files releases, and deploys to that commit", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const BUILT = "e".repeat(40);
    s.trees.set(BUILT, TREE);
    s.onSleep.push(state => { if (state.gate.result) state.gate.result.head = BUILT; });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.commits.get(NEW)).toBe(BUILT);
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({ step: "done", check: { head: BUILT }, merge: { tree: TREE } });
  });

  test("a build whose commit holds other files than the candidate's never deploys", async () => {
    const { s, adapters } = world();
    const BUILT = "e".repeat(40);
    s.trees.set(BUILT, OTHER);
    s.onSleep.push(state => { if (state.gate.result) state.gate.result.head = BUILT; });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "check", reason: "drift", message: expect.stringContaining("doesn't hold exactly") });
    expect(s.calls).toEqual(["fileGate"]);
  });

  test.each([["quick", "passed"], ["off", "not-run"], [null, "passed"]])("refuses a %s check even with status %s", async (level, check) => {
    const { s, adapters } = world();
    s.onSleep.push(state => { if (state.gate.result) Object.assign(state.gate.result, { level, check }); });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "check", reason: "check-level", message: expect.stringContaining("Full check is required") });
    expect(s.calls).toEqual(["fileGate"]);
  });

  test.each([{ role: "viewer", active: true }, { role: "approver", active: false }, { role: null, active: false }])("refuses an approval without current approver standing: %j", async standing => {
    const { s, adapters } = world();
    s.onSleep.push(state => { if (state.gate.approval) Object.assign(state.gate.approval, standing); });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "approval", reason: "approval", message: expect.stringContaining("not an active approver") });
    expect(s.calls).toEqual(["fileGate"]);
  });

  test("release check 3312: complete waits while Toolroll proves the check stopped, then carries on with nobody asked", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const complete = adapters.toolroll.complete;
    let stopping = 2;
    adapters.toolroll.complete = async (task, receipt) => stopping-- > 0
      ? { ok: false, reason: "stopping", message: "Toolroll is still making sure build #2757 stopped. This clears on its own." }
      : complete(task, receipt);
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: true });
    expect(s.calls).toEqual(["fileGate", "complete", "deploy", "switchLinks", "merge", "deleteBranch", "createTag", "propose", "brewMerge"]);
    expect(s.said.some(line => line.includes("Toolroll to make sure the release check stopped"))).toBe(true);
    expect(s.said.join("\n")).not.toMatch(/confirm it stopped/i);
  });

  test("a completion refused for anything else still stops the release at complete", async () => {
    const { adapters } = world();
    adapters.toolroll.complete = async () => ({ ok: false, reason: "not-ready", message: "This assignment still has unresolved execution, scope or decisions." });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "complete" });
  });

  test("revoking the approver while the check runs stops completion", async () => {
    const { s, adapters } = world();
    s.onSleep.push(state => { if (state.gate.result && state.gate.approval) state.gate.approval.active = false; });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "check", reason: "approval" });
    expect(s.calls).toEqual(["fileGate"]);
  });

  test("a branch that moves after gating stops the release before it deploys or merges", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    s.onSleep.push(state => { if (state.gate.result !== null) state.branchHead = OTHER; });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "drift", message: expect.stringContaining("--new") });
    expect(s.calls).toEqual(["fileGate", "complete"]);
    // After the deployment, a moved pull request still stops it before merging.
    const later = world();
    later.s.checks.set(SHA, []);
    later.s.onSleep.push(state => { if (state.installed.services[0] === NEW) state.pr.head = OTHER; });
    expect(await runRelease(options(stateDir()), later.adapters)).toMatchObject({ ok: false, step: "ci", reason: "drift" });
    expect(later.s.calls).not.toContain("merge");
  });

  // 2026-10-26: three releases stopped on one slow answer from GitHub while they waited (git ls-remote, gh).
  test("a short GitHub network timeout while waiting is asked again, not the release's end; one that lasts runs into the step's limit", async () => {
    const SAID = ["fatal: unable to access 'https://github.com/ap9000/toolroll.git/': Recv failure: Operation timed out",
      'Post "https://api.github.com/graphql": net/http: TLS handshake timeout'];
    const flaky = (times: number, said: string) => { let left = times; return () => { if (left > 0) { left--; throw new Error(`failed (exit 128): ${said}`); } }; };
    const { s, adapters } = world();
    const { remoteHead } = adapters.repo, { checks, tag } = adapters.github;
    // While the pull request checks finish (git ls-remote) and while the release publishes (gh): two misses each.
    const whileCi = flaky(2, SAID[0]!), whilePublishing = flaky(2, SAID[1]!);
    adapters.repo.remoteHead = async branch => { if (s.installed.services[0] === NEW && s.tags.size === 0) whileCi(); return remoteHead(branch); };
    adapters.github.tag = async (repo, name) => { if (s.tags.size > 0) whilePublishing(); return tag(repo, name); };
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.said.filter(line => line.includes("GitHub didn't answer in time"))).toEqual(expect.arrayContaining([
      expect.stringContaining("Recv failure: Operation timed out"), expect.stringContaining("TLS handshake timeout")]));

    // GitHub unreachable for the whole step: the step's own limit, saying why.
    const down = world();
    down.adapters.github.checks = async (repo, sha) => { if (down.s.installed.services[0] === NEW) throw new Error(`gh: ${SAID[0]}`); return checks(repo, sha); };
    expect(await runRelease(options(stateDir(), { limits: { ci: 1 } }), down.adapters)).toMatchObject({ ok: false, step: "ci", reason: "timeout", message: expect.stringContaining("Recv failure: Operation timed out") });

    // Anything else still stops the release at once.
    const broken = world();
    broken.adapters.github.checks = async (repo, sha) => { if (broken.s.installed.services[0] === NEW) throw new Error("gh: HTTP 404: Not Found"); return checks(repo, sha); };
    expect(await runRelease(options(stateDir()), broken.adapters)).toMatchObject({ ok: false, step: "ci", reason: "error" });
    for (const [text, transient] of [["Recv failure: Operation timed out", true], ["net/http: TLS handshake timeout", true], ["dial tcp 140.82.112.3:443: i/o timeout", true],
      ["Failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server", true], ["HTTP 404: Not Found", false], ["authentication required", false]] as const)
      expect(transientNetworkError(new Error(text)), text).toBe(transient);
  });

  test("--new sets an unfinished release aside before merging began, and is refused after", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    s.checks.set(SHA, []);
    expect(await runRelease(options(dir, { limits: { ci: 1 } }), adapters)).toMatchObject({ ok: false, step: "ci", reason: "timeout" });
    s.branchHead = OTHER; s.pr.head = OTHER; s.trees.set(OTHER, TREE);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "drift" });
    const fresh = await runRelease(options(dir, { fresh: true, limits: { ci: 1 } }), adapters);
    expect(fresh).toMatchObject({ ok: false, step: "ci", reason: "timeout" });
    expect(fresh.journal?.task.id).toBe(gateTaskId("0.9.52", OTHER));
    expect(fresh.journal?.candidate.sha).toBe(OTHER);
    // Both candidates have the same package version; the second must still deploy its different commit.
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(2);
    expect(s.commits.get(NEW)).toBe(OTHER);
    expect(readdirSync(join(dir, "releases")).filter(name => name.includes("superseded"))).toHaveLength(1);

    const merged = world({ crashAfter: "merge" });
    const other = stateDir();
    await runRelease(options(other), merged.adapters);
    expect(await runRelease(options(other, { fresh: true }), merged.adapters)).toMatchObject({ ok: false, reason: "merging" });
  });

  describe("pull-request checks", () => {
    const repeat = "Windows Job Object containment · c2 × 20";
    const blocked = [
      { status: "queued", conclusion: null, reason: "timeout" },
      { status: "in_progress", conclusion: null, reason: "timeout" },
      ...["failure", "cancelled", "skipped", "timed_out", "neutral", "action_required", "stale", null]
        .map(conclusion => ({ status: "completed", conclusion, reason: "ci-failed" })),
    ];

    test("every required check passed on the gated commit, its newest attempt counting", () => {
      expect(checksVerdict(passing(REQUIRED_PR_CHECKS), REQUIRED_PR_CHECKS)).toEqual({ state: "passed" });
      const rerun = [{ name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }, ...passing(REQUIRED_PR_CHECKS)];
      expect(checksVerdict(rerun, REQUIRED_PR_CHECKS)).toEqual({ state: "passed" });
      expect(checksVerdict(passing(REQUIRED_PR_CHECKS.slice(1)), REQUIRED_PR_CHECKS)).toEqual({ state: "pending", waiting: [`${REQUIRED_PR_CHECKS[0]} (not started)`] });
      expect(checksVerdict([...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "in_progress", conclusion: null }], REQUIRED_PR_CHECKS)).toMatchObject({ state: "pending" });
      // An absent job that GitHub reports as skipped (or a cancelled one) is not a pass.
      for (const conclusion of ["skipped", "cancelled", "timed_out", "neutral", "failure"]) {
        expect(checksVerdict([...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion }], REQUIRED_PR_CHECKS), conclusion).toMatchObject({ state: "failed" });
      }
    });

    test("pending checks wait out their limit and never merge; a failed one stops at once", async () => {
      const pending = world();
      pending.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS.slice(0, 3)));
      expect(await runRelease(options(stateDir(), { limits: { ci: 5 } }), pending.adapters)).toMatchObject({ ok: false, step: "ci", reason: "timeout" });
      expect(pending.s.calls).not.toContain("merge");

      const failed = world();
      // Failing only after the gate's early look, so it's the ci step that stops.
      failed.s.onSleep.push(state => { if (state.gate.result !== null) state.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }]); });
      expect(await runRelease(options(stateDir()), failed.adapters)).toMatchObject({ ok: false, step: "ci", reason: "ci-failed", message: expect.stringContaining("Nothing was merged") });
      expect(failed.s.calls).toEqual(["fileGate", "complete", "deploy", "switchLinks"]);
    });

    test("the newest attempt counts for extra checks too, while every required name must still be present", () => {
      expect(REQUIRED_PR_CHECKS).not.toContain(repeat);
      const failure = { name: repeat, status: "completed", conclusion: "failure" };
      const success = passing([repeat]);
      expect(checksVerdict([...passing(REQUIRED_PR_CHECKS), failure, ...success], REQUIRED_PR_CHECKS)).toEqual({ state: "passed" });
      expect(checksVerdict([...passing(REQUIRED_PR_CHECKS), ...success, failure], REQUIRED_PR_CHECKS))
        .toEqual({ state: "failed", failed: [`${repeat} (failure)`] });
      expect(checksVerdict([...passing(REQUIRED_PR_CHECKS.slice(1)), ...success], REQUIRED_PR_CHECKS))
        .toEqual({ state: "pending", waiting: [`${REQUIRED_PR_CHECKS[0]} (not started)`] });
    });

    test.each(blocked)("an extra Windows repeat check blocks CI at $status/$conclusion and resumes after success", async ({ status, conclusion, reason }) => {
      const dir = stateDir();
      const { s, adapters } = world();
      s.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS), { name: repeat, status, conclusion }]);
      const result = await runRelease(options(dir, { limits: { ci: 1 } }), adapters);
      expect(result).toMatchObject({ ok: false, step: "ci", reason });
      expect(s.calls).toEqual(["fileGate", "complete", "deploy", "switchLinks"]);
      if (reason === "ci-failed") expect(result).toMatchObject({ message: expect.stringContaining(repeat) });
      s.checks.get(SHA)!.push(...passing([repeat]));
      // A failure after the deploy needs a person's fresh approval (Alex, 2026-10-25): green checks alone don't resume.
      if (reason === "ci-failed") {
        expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed", message: expect.stringContaining("needs a person's approval again") });
        expect(s.calls).not.toContain("merge");
        return;
      }
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
      for (const mutation of MUTATIONS) expect(s.calls.filter(one => one === mutation), mutation).toHaveLength(1);
    });

    // The gate's early look, before anyone is asked to approve: only an already failed required check stops there.
    const NOT_FINISHED = "not finished yet", UNREADABLE = "Couldn't read the pull request checks";
    const failing = (conclusion: string) => [...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "completed" as const, conclusion }];
    const early: [string, (w: ReturnType<typeof world>) => void, { stop: string | null; line: string | null }][] = [
      ["a failed required check stops before filing or approval", w => { w.s.checks.set(SHA, failing("failure")); }, { stop: "ci-failed", line: null }],
      ["a cancelled required check stops before filing or approval", w => { w.s.checks.set(SHA, failing("cancelled")); }, { stop: "ci-failed", line: null }],
      // Checks not started or still running no longer hold the gate (Alex, 2026-10-29): see "a person's release asks
      // during CI" below.
      ["unreadable checks are waited out, never taken for a pass", w => {
        const checks = w.adapters.github.checks;
        let first = true;
        w.adapters.github.checks = async (repo, sha) => { if (first) { first = false; throw new Error("HTTP 502"); } return checks(repo, sha); };
      }, { stop: null, line: UNREADABLE }],
      ["passed checks continue", () => {}, { stop: null, line: null }],
    ];
    test.each(early)("at the gate, %s", async (_what, setup, { stop, line }) => {
      const dir = stateDir();
      const w = world();
      w.s.gateSeesChecks = true;
      setup(w);
      const outcome = await runRelease(options(dir, { limits: { gate: 1 } }), w.adapters);
      const said = w.s.said.join("\n");
      if (line !== null) expect(said).toContain(line);
      if (stop !== null) {
        // A red or unfinished pull request never reaches the approval step: nothing filed, nobody asked.
        expect(outcome).toMatchObject({ ok: false, step: "gate", reason: stop, message: expect.stringContaining(REQUIRED_PR_CHECKS[0]) });
        expect(w.s.calls).toEqual([]);
        expect(said).not.toContain("needs your approval");
        // Once the job passes on a rerun, the same command goes on from the gate.
        w.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
        expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: true });
        expect(w.s.calls.filter(one => one === "fileGate")).toHaveLength(1);
        return;
      }
      expect(outcome).toMatchObject({ ok: true });
      if (line === null) for (const one of [NOT_FINISHED, UNREADABLE]) expect(said).not.toContain(one);
    });

    test("a gate whose filed task lost its answer resumes with that task even after a check failed", async () => {
      const dir = stateDir();
      const { s, adapters } = world({ crashAfter: "fileGate" });
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "gate" });
      s.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }]);
      const outcome = await runRelease(options(dir), adapters);
      expect(outcome).toMatchObject({ ok: false, step: "ci", reason: "ci-failed" });
      expect(outcome.ok === false && outcome.message).not.toContain("Nothing was filed");
      expect(s.calls.filter(one => one === "fileGate")).toHaveLength(1);
    });

    test("a release resumed past the gate checks CI again before deployment", async () => {
      const dir = stateDir();
      const { s, adapters } = world();
      const person = s.onSleep[0]!;
      s.onSleep = [];
      expect(await runRelease(options(dir, { limits: { approval: 1 } }), adapters)).toMatchObject({ ok: false, step: "approval" });
      // Failed now: the pre-deploy read must see it, even on an old journal.
      s.gateSeesChecks = true;
      s.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }]);
      s.onSleep = [person];
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
      expect(s.calls).toEqual(["fileGate", "complete"]);
    });

    // Which statuses block is the table above; here one waiting and one failed status prove the re-read before merge.
    test.each([blocked[0]!, blocked[2]!])("re-fetches all checks before merge and blocks an extra check now at $status/$conclusion", async ({ status, conclusion }) => {
      const { s, adapters } = world();
      const checks = adapters.github.checks;
      let reads = 0;
      adapters.github.checks = async (repo, sha) => {
        if (sha !== SHA) return checks(repo, sha);
        reads += 1;
        return [...passing(REQUIRED_PR_CHECKS), ...(reads <= 3 ? passing([repeat]) : [{ name: repeat, status, conclusion }])].map((run, i) => ({ id: i + 1, app: "github-actions", suite: 1, head: sha, ...run }));
      };
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "merge", reason: "ci-failed" });
      // The gate, pre-deploy check, ci step, and re-read at merge.
      expect(reads).toBe(4);
      expect(s.calls).toEqual(["fileGate", "complete", "deploy", "switchLinks"]);
      expect(s.pr.state).toBe("open");
    });
  });

  // CI tests the pull request's head, not GitHub's merge commit: the merged tree is the tested tree only when the branch
  // already holds main's head, so a branch behind main is refused at the gate and again right before the merge.
  test("attack: a branch behind main is refused at the gate, before anything is filed", async () => {
    const { s, adapters } = world();
    s.mainMoved = true;
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "gate", reason: "base-moved", message: expect.stringMatching(/^The branch is behind main; update it and push\..*Nothing was filed/) });
    expect(s.calls).toEqual([]);
  });

  test("eval review 1 #4: main moving between the comparison and the merge is refused, read from GitHub again", async () => {
    const { s, adapters } = world();
    // GitHub's main moves in the moment after the merge step compared it (the read right before the merge sees it).
    let mergeStep = 0;
    s.mainAt = () => s.calls.includes("deploy") && ++mergeStep >= 2 ? "f".repeat(40) : null;
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "merge", reason: "base-moved", message: expect.stringContaining("Main moved to fffffff") });
    expect(s.calls).not.toContain("merge");
    expect(s.pr.state).toBe("open");
  });

  test("eval review 1 #4: a person's release also refuses absent or unreadable protection", async () => {
    // Unreadable is its own stop ("couldn't read GitHub"), never "doesn't hold"; both stop before anything is filed.
    for (const [upToDate, reason] of [[false, "base-unprotected"], [null, "github-unreadable"]] as const) {
      const { s, adapters } = world();
      s.upToDate = upToDate;
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason, message: upToDate === null ? expect.stringMatching(/^Couldn't read GitHub's branch protection for main/) : expect.stringMatching(/^main's protection doesn't hold/) });
      expect(s.calls).not.toContain("fileGate");
      expect(s.calls).not.toContain("merge");
    }
  });

  test("eval review 2 #1, test-matrix: a person's release names exactly what main's protection lacks, and every required check must be in it", async () => {
    const { s, adapters } = world();
    s.protection = { effective: false, missing: ["classic protection: \"Do not allow bypassing the above settings\" is off, so administrators can merge past it"], notYetRequired: [] };
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason: "base-unprotected", message: expect.stringContaining(s.protection.missing[0]!) });
    expect(s.calls).not.toContain("merge");
    // Publication's release proof trusts what main's protection required at the merge: no required check is report-only.
    expect(PROTECTION_REPORT_ONLY_CHECKS).toEqual([]);
    expect(PROTECTION_MINIMUM_CHECKS).toEqual([...REQUIRED_PR_CHECKS]);
    const lacking = world();
    lacking.s.protection = { effective: false, missing: ["classic protection: required checks lack node 22 · ubuntu-latest, node 22 · macos-latest (add them to main's required status checks: a release's proof trusts what main required)"], notYetRequired: [] };
    expect(await runRelease(options(stateDir()), lacking.adapters)).toMatchObject({ ok: false, reason: "base-unprotected", message: expect.stringContaining("required checks lack node 22 · ubuntu-latest, node 22 · macos-latest (add them") });
    expect(lacking.s.calls).not.toContain("merge");
    expect(lacking.s.calls).not.toContain("createTag");
  });

  test("attack: main moving after the gate is refused right before the merge", async () => {
    const { s, adapters } = world();
    // main gains a commit the branch lacks once the gate is filed and approved, while the release waits for its check.
    s.onSleep.push(state => { if (state.gate.approval !== null) state.mainMoved = true; });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "merge", reason: "base-moved", message: expect.stringMatching(/^The branch is behind main; update it and push\..*Nothing was merged/) });
    expect(s.calls).toContain("fileGate");
    expect(s.calls).not.toContain("merge");
    expect(s.pr.state).toBe("open");
  });

  test("a merge commit whose tree is not the gated tree is never tagged", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    s.trees.set(MERGE, OTHER);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "tree", reason: "tree-mismatch" });
    expect(s.calls).not.toContain("createTag");
    expect(s.tags.size).toBe(0);
  });

  test("a version tag already on another commit is a conflict, not a reason to move it", async () => {
    const { s, adapters } = world();
    s.onSleep.push(state => { if (state.gate.result !== null) state.tags.set("v0.9.52", OTHER); });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "tag", reason: "conflict" });
    expect(s.calls).not.toContain("createTag");
  });

  test("a recovered merge refuses a different head and never deletes a reused branch", async () => {
    for (const changePr of [false, true]) {
      const dir = stateDir();
      const { s, adapters } = world({ crashAfter: "merge" });
      await runRelease(options(dir), adapters);
      if (changePr) s.pr.head = OTHER;
      else s.branchHead = OTHER;
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "merge" });
      expect(s.calls).not.toContain("deleteBranch");
      expect(s.calls).not.toContain("createTag");
    }
  });

  test.each(RELEASE_TAG_CHECKS)("a failed tag check (%s) refuses publication completion and Homebrew", async name => {
    const { s, adapters } = world();
    const tag = adapters.github.createTag;
    adapters.github.createTag = async (...args) => {
      await tag(...args);
      s.checks.set(MERGE, [...tagPassing(RELEASE_TAG_CHECKS.filter(one => one !== name)), { name, status: "completed", conclusion: "failure", workflowPath: ".github/workflows/publish.yml" }]);
    };
    const result = await runRelease(options(stateDir()), adapters);
    expect(result).toMatchObject({ ok: false, step: "publish", reason: "publish-failed" });
    expect(result.journal?.published).toBeNull();
    expect(s.calls).not.toContain("propose");
  });

  test("publication resume refuses a moved tag", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    adapters.github.release = async () => false;
    expect(await runRelease(options(dir, { limits: { publish: 1 } }), adapters)).toMatchObject({ ok: false, step: "publish", reason: "timeout" });
    s.tags.set("v0.9.52", OTHER);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "publish", reason: "conflict" });
    expect(s.calls).not.toContain("propose");
  });

  test("Homebrew waits for checks to register and for every check to pass", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, []);
    let waits = 0;
    s.onSleep.push(state => {
      if (state.brew.kind !== "proposed") return;
      expect(state.calls).not.toContain("brewMerge");
      waits += 1;
      state.checks.set(`brew:${OTHER}`, waits === 1
        ? [...passing(["lint"]), { name: "brew test", status: "in_progress", conclusion: null, app: "github-actions" }]
        : passing(["lint", "brew test"]).map(run => ({ ...run, app: "github-actions" })));
    });
    // The release is published at once; Homebrew is left pending, and the next run finishes it, waiting for the checks.
    const dir = stateDir();
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true, journal: { step: "homebrew", published: expect.anything(), homebrew: { state: "pending", merged: false } } });
    expect(state(s).calls).not.toContain("brewMerge");
    expect(waits).toBe(0);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true, journal: { step: "done", homebrew: { state: "current", merged: true } } });
    expect(waits).toBe(2);
  });

  test("an older release never overwrites a newer formula: before proposing, and right before merging", async () => {
    const before = world();
    before.s.brew = { kind: "newer", version: "0.9.60" };
    expect(await runRelease(options(stateDir()), before.adapters)).toMatchObject({ ok: true, journal: { step: "done", homebrew: { state: "superseded", merged: false } } });
    expect(before.s.calls).not.toContain("propose");
    expect(before.s.calls).not.toContain("brewMerge");
    // A newer formula lands while the change's checks run: the change is never merged over it.
    const during = world();
    during.adapters.homebrew.statuses = async () => { if (during.s.brew.kind === "proposed") during.s.brew = { kind: "newer", version: "0.9.60" }; return []; };
    expect(await runRelease(options(stateDir()), during.adapters)).toMatchObject({ ok: true, journal: { homebrew: { state: "superseded" } } });
    expect(during.s.calls).toContain("propose");
    expect(during.s.calls).not.toContain("brewMerge");
  });

  test.each([
    ["another pull request for the same version", (s: World) => { s.brew = { kind: "proposed", pr: 99, head: OTHER }; }],
    ["the proposed change's head moved", (s: World) => { s.brew = { kind: "proposed", pr: 12, head: "f".repeat(40) }; }],
    ["the proposed change was closed (a fork's of the same name never counts as it)", (s: World) => { s.brew = { kind: "missing" }; }],
  ] as const)("security scan: finishing Homebrew never merges when %s", async (_name, change) => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, []);
    const dir = stateDir();
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true, journal: { homebrew: { state: "pending", pr: 12, head: OTHER } } });
    change(s);
    s.checks.set(`brew:${OTHER}`, passing(["brew test"]).map(run => ({ ...run, app: "github-actions" })));
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true, journal: { step: "homebrew", homebrew: { state: "failed", merged: false } } });
    expect(s.calls).not.toContain("brewMerge");
    expect(s.calls.filter(one => one === "propose")).toHaveLength(1);
  });

  test("security scan: a change whose formula isn't npm's tarball with its sha256 (or isn't the tap's own) is never merged", async () => {
    const { s, adapters } = world();
    s.brewVerified = { ok: false, why: "ap9000/homebrew-toolroll #12's formula isn't npm's 0.9.52 tarball with its sha256 aaaaaaaaaaaa" };
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true, journal: { homebrew: { state: "failed", why: expect.stringContaining("sha256") } } });
    expect(s.calls).not.toContain("brewMerge");
  });

  test("pipeline-speed item 3: publication waits for publish.yml's named jobs only, never main's own CI on the merge commit", async () => {
    const { tagChecksVerdict } = await import("./release.js");
    const PUBLISH = ".github/workflows/publish.yml";
    const one = (name: string, workflowPath: string | null, conclusion = "success", status = "completed", app: string | null = "github-actions") => ({ name, status, conclusion: status === "completed" ? conclusion : null, workflowPath, app });
    const tag = RELEASE_TAG_CHECKS.map(name => one(name, PUBLISH));
    // main's push CI still running (or failed) on the merge commit doesn't hold the published release.
    expect(tagChecksVerdict([...tag, one("node 22 · macos-latest", ".github/workflows/ci.yml", "", "in_progress"), one("node 24 · ubuntu-latest", ".github/workflows/ci.yml", "failure")])).toEqual({ state: "passed" });
    // The publish job skipped (a macOS leg failed) or failed is a failed publication; not started yet is pending.
    expect(tagChecksVerdict([...tag.filter(run => run.name !== "publish"), one("publish", PUBLISH, "skipped")])).toMatchObject({ state: "failed" });
    expect(tagChecksVerdict([])).toMatchObject({ state: "pending" });
    // Security scan: a check of the same name from another workflow, from a run with no bound path, or from another app
    // never stands in for it.
    for (const fake of [one("publish", ".github/workflows/other.yml"), one("publish", null), one("publish", PUBLISH, "success", "completed", "vercel")]) {
      expect(tagChecksVerdict([...tag.filter(run => run.name !== "publish"), fake])).toMatchObject({ state: "pending" });
    }
  });

  test("the CLI says the release is published and Homebrew pending, and how to finish it", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, []);
    const lines: string[] = [];
    const dir = stateDir();
    expect(await runRelease(options(dir), { ...adapters, say: line => lines.push(line) })).toMatchObject({ ok: true });
    expect(lines.at(-1)).toMatch(/^Published v0\.9\.52 .*; Homebrew pending: .*Finish it with `toolroll release toolroll\/simplify-release --repo \/rv`\.$/);
  });

  test("Homebrew with no registered checks times out without merging", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, []);
    await expectHomebrew(adapters, "pending", { limits: { homebrew: 1 } });
    expect(s.calls).not.toContain("brewMerge");
  });

  test("a tap that runs no checks is merged without waiting for any", async () => {
    const { s, adapters } = world();
    s.brewChecked = false;
    s.checks.set(`brew:${OTHER}`, []);
    const dir = stateDir();
    expect(await runRelease(options(dir, { limits: { homebrew: 1 } }), adapters)).toMatchObject({ ok: true, journal: { step: "homebrew" } });
    expect(await runRelease(options(dir, { limits: { homebrew: 1 } }), adapters)).toMatchObject({ ok: true, journal: { step: "done" } });
    expect(s.calls).toContain("brewMerge");
  });

  test("a tap that runs no checks still stops on a failed commit status", async () => {
    const { s, adapters } = world();
    s.brewChecked = false;
    s.checks.set(`brew:${OTHER}`, []);
    s.brewStatuses = [{ name: "status: external", status: "completed", conclusion: "failure" }];
    await expectHomebrew(adapters, "failed");
    expect(s.calls).not.toContain("brewMerge");
  });

  test("a green status doesn't stand in for the checks a tap's workflow owes", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, []);
    s.brewStatuses = [{ name: "status: lint", status: "completed", conclusion: "success" }];
    await expectHomebrew(adapters, "pending", { limits: { homebrew: 1 } });
    expect(s.calls).not.toContain("brewMerge");
  });

  test("another app's green check doesn't stand in for the tap's own workflow", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, [{ name: "Vercel", status: "completed", conclusion: "success", app: "vercel" }]);
    await expectHomebrew(adapters, "pending", { limits: { homebrew: 1 } });
    expect(s.calls).not.toContain("brewMerge");
  });

  test("another app's green check never hides the workflow's failed one of the same name", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, [
      { name: "brew test", status: "completed", conclusion: "failure", app: "github-actions" },
      { name: "brew test", status: "completed", conclusion: "success", app: "vercel" },
    ]);
    await expectHomebrew(adapters, "failed");
    expect(s.calls).not.toContain("brewMerge");
  });

  test("a green status never hides a failed check that shares its name", async () => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, [{ name: "status: external", status: "completed", conclusion: "failure" }]);
    s.brewStatuses = [{ name: "status: external", status: "completed", conclusion: "success" }];
    await expectHomebrew(adapters, "failed");
    expect(s.calls).not.toContain("brewMerge");
  });

  test("a pending status holds the merge even when the checks passed", async () => {
    const { s, adapters } = world();
    s.brewStatuses = [{ name: "status: external", status: "in_progress", conclusion: null }];
    await expectHomebrew(adapters, "pending", { limits: { homebrew: 1 } });
    expect(s.calls).not.toContain("brewMerge");
  });

  test("a tap that runs no checks still stops on a check some app did register and fail", async () => {
    const { s, adapters } = world();
    s.brewChecked = false;
    s.checks.set(`brew:${OTHER}`, [{ name: "external CI", status: "completed", conclusion: "failure" }]);
    await expectHomebrew(adapters, "failed");
    expect(s.calls).not.toContain("brewMerge");
  });

  test.each(["failure", "skipped", "cancelled", "timed_out"])("Homebrew refuses a %s check", async conclusion => {
    const { s, adapters } = world();
    s.checks.set(`brew:${OTHER}`, [...passing(["lint"]), { name: "brew test", status: "completed", conclusion }]);
    await expectHomebrew(adapters, "failed");
    expect(s.calls).not.toContain("brewMerge");
  });

  test("a deployment that doesn't leave the service on the new build stops before relinking or merging", async () => {
    const { s, adapters } = world();
    adapters.toolroll.deploy = async () => ({ ok: true, runtime: NEW });
    expect(await runRelease(options(stateDir(), { limits: { deploy: 1 } }), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "timeout" });
    expect(s.calls).not.toContain("switchLinks");
    expect(s.calls).not.toContain("merge");
    // Work that started after the quiet step: waited out (deploy-busy) only when the plane proves nothing changed.
    const refused = world();
    const busy = async () => ({ ok: false as const, message: "Current work must finish first." });
    refused.adapters.toolroll.deploy = busy;
    expect(await runRelease(options(stateDir()), refused.adapters)).toMatchObject({ ok: false, step: "deploy", reason: "deploy-busy", message: expect.stringContaining("Nothing was changed") });
    const uncertain = world();
    uncertain.adapters.toolroll.deploy = busy;
    uncertain.adapters.toolroll.deploymentIdle = async () => false;
    expect(await runRelease(options(stateDir()), uncertain.adapters)).toMatchObject({ ok: false, step: "deploy", reason: "deploy", message: expect.stringContaining("Current work must finish first") });
    // The runtime comes from the deployer's JSON and must be a dist folder.
    const odd = world();
    odd.adapters.toolroll.deploy = async () => ({ ok: true, runtime: "/state/staged-upgrades/browser-new/runtime" });
    expect(await runRelease(options(stateDir()), odd.adapters)).toMatchObject({ ok: false, step: "deploy", reason: "deploy", message: expect.stringContaining("not a dist folder") });
  });

  test("relinks both CLI names to the deployer's runtime/bin.js, and a failed relink puts them back and resumes without redeploying", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    s.linkFails = true;
    const first = await runRelease(options(dir), adapters);
    expect(first).toMatchObject({ ok: false, step: "link", reason: "link", message: expect.stringContaining("point where they did") });
    // Tried a bounded number of times, each one put back.
    expect(s.calls.filter(one => one === "switchLinks")).toHaveLength(3);
    expect([...s.links.values()]).toEqual([`${OLD}/bin.js`, `${OLD}/bin.js`]);
    // Where they pointed is saved before anything moves, with the runtime the deployer named.
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({
      deploy: { runtime: NEW }, links: [{ name: "toolroll", before: `${OLD}/bin.js` }, { name: "standing-orders", before: `${OLD}/bin.js` }],
    });
    expect(s.calls).not.toContain("merge");
    s.linkFails = false;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
    expect(s.calls.filter(one => one === "switchLinks")).toHaveLength(4);
    expect([...s.links.values()]).toEqual([`${NEW}/bin.js`, `${NEW}/bin.js`]);
  });

  test("a relink that leaves one CLI name on another build stops before merging", async () => {
    const { s, adapters } = world();
    adapters.toolroll.switchLinks = async () => { s.installed = { ...s.installed, clis: [{ name: "toolroll", runtime: NEW }, { name: "standing-orders", runtime: OLD }] }; };
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "link", reason: "mixed-runtime" });
    expect(s.calls).not.toContain("merge");
  });

  test("a deployment that stopped before its swap with new work paused names the guided gate release", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const id = "0f1e2d3c-4b5a-4968-8776-655443322110";
    const deploy = adapters.toolroll.deploy;
    adapters.toolroll.deploy = async () => ({ ok: false, message: "killed", gate: { id, phase: "preparing" } });
    const stopped = await runRelease(options(dir), adapters);
    expect(stopped).toMatchObject({ ok: false, step: "deploy", reason: "gate-held", message: expect.stringContaining(`toolroll release --release-gate ${id}`) });
    // Recovery that still finds the pause says the same, and nothing deploys again until it is lifted.
    adapters.toolroll.recoverDeploy = async () => ({ ok: false, message: "exit 1", gate: { id, phase: "preparing" } });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "gate-held" });
    expect(s.calls).toEqual(["fileGate", "complete"]);
    // Once `toolroll release --release-gate` lifted it, recovery finds nothing held and the release deploys.
    adapters.toolroll.recoverDeploy = async () => ({ ok: true });
    adapters.toolroll.deploy = deploy;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
  });

  test("an interrupted deployment recovers its saved stage before retrying, even when the new runtime is linked", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const stages: string[] = [], actions: string[] = [];
    const deploy = adapters.toolroll.deploy;
    adapters.toolroll.deploy = async input => {
      expect(readJournal(journalFile(dir, "toolroll/simplify-release"))?.deployAttempt?.stage).toBe(input.stage);
      stages.push(input.stage); actions.push("deploy");
      await deploy(input);
      return stages.length === 1 ? { ok: false, message: "exit 124" } : { ok: true, runtime: NEW };
    };
    adapters.toolroll.recoverDeploy = async input => {
      actions.push("recover");
      expect(input).toMatchObject({ stage: stages[0], run: 2757, worktree: "/worktrees/release" });
      s.installed = { services: [OLD], clis: [{ name: "toolroll", runtime: OLD }, { name: "standing-orders", runtime: OLD }] };
      return { ok: true };
    };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "deploy" });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(actions).toEqual(["deploy", "recover", "deploy"]);
    expect(stages[1]).not.toBe(stages[0]);
  });

  test.each([false, true])("failed deployment recovery blocks another attempt, including --new=%s", async fresh => {
    const dir = stateDir();
    const { s, adapters } = world({ crashAfter: "deploy" });
    await runRelease(options(dir), adapters);
    adapters.toolroll.recoverDeploy = async () => ({ ok: false, message: "previous service is not confirmed running" });
    expect(await runRelease(options(dir, { fresh }), adapters)).toMatchObject({ ok: false, reason: "deploy-recovery" });
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
    expect(s.calls).not.toContain("merge");
  });

  test("waits until nothing builds before deploying", async () => {
    const { s, adapters } = world();
    s.running = 2;
    s.onSleep.push(state => { if (state.gate.completion !== null) state.running = 0; });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.said).toContain("  waiting for running work to finish (up to 60 min)");
  });

  describe("before anything changes", () => {
    const refusedWith = async (change: (s: ReturnType<typeof world>["s"]) => void, reason: string) => {
      const dir = stateDir();
      const { s, adapters } = world();
      change(s);
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "preflight", reason, journal: null });
      expect(s.calls).toEqual([]);
      expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toBeNull();
    };
    test("the console, worker and both CLI names run one build", () => refusedWith(s => { s.installed.clis[1]!.runtime = NEW; }, "mixed-runtime"));
    test("a mixed-runtime stop names the command that fixes it, and says the command is newer than the service", async () => {
      const { s, adapters } = world();
      s.installed = { services: [OLD], clis: [{ name: "toolroll", runtime: NEW }, { name: "standing-orders", runtime: NEW }], versions: { [OLD]: "0.9.116", [NEW]: "0.9.127" } } as typeof s.installed;
      const stopped = await runRelease(options(stateDir()), adapters);
      expect(stopped).toMatchObject({ ok: false, step: "preflight", reason: "mixed-runtime" });
      expect(stopped.ok ? "" : stopped.message).toContain("`toolroll` is 0.9.127, newer than the 0.9.116 your service runs. Run `toolroll update --yes` to bring them to one verified build, then release again.");
    });
    test("the lead wrote the version's CHANGELOG entry", () => refusedWith(s => { s.files.set("CHANGELOG.md", "## 0.9.51\n"); }, "changelog"));
    test("the version is new", () => refusedWith(s => { s.tags.set("v0.9.52", OTHER); }, "version"));
    test("the branch has an open pull request at its head", () => refusedWith(s => { s.pr.head = OTHER; }, "drift"));
  });
});

// ------------------------------------------------------------------ one approval per release (release-once.md)

describe("toolroll release: a branch behind main is updated, and is a new candidate (plain-toolroll.md P2.6)", () => {
  const NEWER = "e".repeat(40);
  const updating = (s: ReturnType<typeof world>["s"], adapters: ReleaseAdapters, answer?: { ok: false; why: string }) => {
    const asked: { expected: string }[] = [];
    adapters.github.updateBranch = async (_repo, _pr, expected) => {
      asked.push({ expected });
      if (answer !== undefined) return answer;
      moveTo(s, NEWER);
      s.mainMoved = false;
      return { ok: true };
    };
    return asked;
  };

  test("at the gate: updated under the gated head, and the new head is what's filed", async () => {
    const { s, adapters } = world();
    s.mainMoved = true;
    const asked = updating(s, adapters);
    const dir = stateDir();
    await runRelease(options(dir), adapters);
    expect(asked).toEqual([{ expected: SHA }]);
    const journal = readJournal(journalFile(dir, options(dir).branch))!;
    expect(journal.candidate.sha).toBe(NEWER);
    expect(journal.task.id).toBe(gateTaskId(journal.packageVersion, NEWER));
  });

  test("attack: an update racing a push aborts, and nothing moves", async () => {
    const { s, adapters } = world();
    s.mainMoved = true;
    updating(s, adapters, { ok: false, why: "expected head sha didn't match" });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason: "drift", message: expect.stringContaining("expected head sha") });
    expect(s.calls).toEqual([]);
    expect(s.branchHead).toBe(SHA);
  });

  test("attack: a head that already moved is never updated", async () => {
    const { s, adapters } = world();
    s.mainMoved = true;
    const asked = updating(s, adapters);
    s.pr = { ...s.pr, head: OTHER };
    await runRelease(options(stateDir()), adapters);
    expect(asked).toEqual([]);
  });

  test("attack: no approval crosses the update: never carried, and the authority stops first", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    const asked = updating(s, adapters);
    // Main moves once the release is approved and its lease held: it reaches the merge with an approval to lose.
    s.onSleep.push(state => { if (state.gate.approval !== null) state.mainMoved = true; });
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "approval", message: expect.stringContaining("needs a person's approval") });
    expect(asked).toEqual([{ expected: SHA }]);
    expect(rel.approvalsNeeded.join()).toContain("brought up to main");
    expect(s.calls).not.toContain("merge");
    expect(readJournal(journalFile(dir, options(dir).branch))?.needsApproval).toBe(true);
  });

  test("attack: a coordinator that lost the lease doesn't update", async () => {
    const { s, adapters } = releaseWorld();
    const asked = updating(s, adapters);
    s.onSleep.push(state => { if (state.gate.approval !== null) state.mainMoved = true; });
    adapters.release!.renew = async () => false;
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason: "lease" });
    expect(asked).toEqual([]);
  });
});

describe("toolroll release: one approval per release", () => {
  test.each(["approval", "check", "complete", "quiet"] as const)("a head move during the %s wait restarts from check for the new tip; nothing from the old step runs afterwards", async during => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    let moved = false;
    const move = () => { if (!moved) { moved = true; moveTo(s, NEXT); } };
    if (during === "approval") {
      // Approved first, then moved before the coordinator saw the yes: the restart files nothing new for a person.
      s.onSleep.unshift(state => { if (state.gate.approval !== null && !moved) move(); });
    } else if (during === "check") s.onSleep.unshift(state => { if (state.gate.approval !== null && state.gate.result === null && rel.tasks.size > 0) move(); });
    else if (during === "complete") {
      const complete = adapters.toolroll.complete;
      adapters.toolroll.complete = async (task, receipt) => { if (!moved) { move(); throw new Error("interrupted before completing"); } return complete(task, receipt); };
    } else {
      s.running = 1;
      s.onSleep.unshift(state => { if (state.gate.completion !== null && !moved) { move(); state.running = 0; } });
    }
    let outcome = await runRelease(options(dir), adapters);
    if (!outcome.ok && outcome.reason === "error") outcome = await runRelease(options(dir), adapters);
    expect(outcome, JSON.stringify(outcome.ok ? null : outcome.message)).toMatchObject({ ok: true });
    const journal = readJournal(journalFile(dir, "toolroll/simplify-release"))!;
    expect(journal.candidate).toEqual({ sha: NEXT, tree: TREE2 });
    expect(journal.merge?.sha).toBe(MERGE);
    expect(s.pr.head).toBe(NEXT);
    // The old candidate never deployed or merged: one deploy, of the new tip.
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
    expect([...rel.ops.values()].map(op => `${op.kind}:${op.candidate.slice(0, 1)}:${op.state}`)).toEqual(["deploy:f:succeeded", "merge:f:succeeded"]);
    // The summary and the merge message list the commit that landed after the approval.
    expect(journal.landed).toEqual([{ sha: NEXT, files: [{ path: "src/a.test.ts", added: 3, deleted: 1 }] }]);
    expect(rel.merges.at(-1)).toContain(`${NEXT.slice(0, 7)}: src/a.test.ts (+3 −1)`);
    expect(s.said.join("\n")).toContain("Landed after the approval (1 commit)");
  });

  test("an old candidate's failed check, with the head already moved: the release restarts for the new tip instead of stopping", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    let failed = false;
    s.onSleep.unshift(state => {
      if (!failed && state.gate.approval?.basis === "password" && state.gate.result === null) {
        failed = true;
        state.gate.result = { run: 2756, head: SHA, check: "failed", level: "full", receipt: "r-old", worktree: "/w" };
        moveTo(state, NEXT);
      }
    });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))?.candidate.sha).toBe(NEXT);
  });

  test("a refused carry files the new head's gate the ordinary way and stops at approval", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld({ carryRefused: "src/serve.ts isn't a test, a doc or the changelog" });
    let moved = false, approvals = 0;
    s.onSleep = [state => {
      if (state.gate.approval === null && state.gate.exists && approvals++ === 0) state.gate.approval = { by: "alex", at: new Date(state.now).toISOString(), digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
      else if (!moved && rel.tasks.size > 0) { moved = true; moveTo(state, NEXT); }
    }];
    const outcome = await runRelease(options(dir, { limits: { approval: 30 } }), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "approval", reason: "timeout" });
    expect(rel.carries).toEqual([NEXT]);
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({ candidate: { sha: NEXT }, task: { id: gateTaskId("0.9.52", NEXT) }, authority: null });
    expect(s.calls.filter(one => one === "fileGate")).toHaveLength(2);
  });

  test.each(["deploy", "ci"] as const)("a head move during %s (after the deploy reservation) stops the release; the new commit needs a person and A is never merged", async during => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    if (during === "deploy") {
      const deploy = adapters.toolroll.deploy;
      adapters.toolroll.deploy = async input => { const result = await deploy(input); moveTo(s, NEXT); return result; };
    } else s.checks.set(SHA, []);
    if (during === "ci") s.onSleep.push(state => { if (rel.state === "deploying" && state.branchHead === SHA) moveTo(state, NEXT); });
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "drift" });
    expect(s.calls).not.toContain("merge");
    expect(rel.carries).toEqual([]);
  });

  test("a revoke during the CI wait: the merge reservation refuses and nothing merges", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    s.checks.set(SHA, []);
    s.onSleep.push(state => { if (rel.state === "deploying") { rel.state = "revoked"; state.checks.set(SHA, passing(REQUIRED_PR_CHECKS)); } });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "merge", reason: "release" });
    expect(s.calls).not.toContain("merge");
  });

  test.each([
    ["retargeted to another base", (s: ReturnType<typeof world>["s"]) => { s.pr = { ...s.pr, base: "release-branch" }; }],
    ["closed and reopened as a new pull request", (s: ReturnType<typeof world>["s"]) => { s.pr = { ...s.pr, number: 171 }; }],
    ["the head branch renamed", (s: ReturnType<typeof world>["s"]) => { s.branchHead = null; s.pr = { ...s.pr, state: "closed" }; }],
  ])("attack 14, PR identity: %s stops the release at the next identity check", async (_name, change) => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    s.onSleep.unshift(state => { if (rel.tasks.size > 0 && state.gate.result === null) change(state); });
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "drift" });
    expect(s.calls).not.toContain("deploy");
  });

  describe("security review: a carried gate stands only on a live release predicate that applies and accepts it", () => {
    test.each([
      ["the authority row is missing", (rel: ReturnType<typeof releaseWorld>["rel"]) => { rel.live = () => ({ applies: false, ok: false, why: null }); }],
      ["it belongs to a different task", (rel: ReturnType<typeof releaseWorld>["rel"]) => { rel.tipTask = "release-0.9.52-0000000"; }],
      ["the generation was revoked", (rel: ReturnType<typeof releaseWorld>["rel"]) => { rel.state = "revoked"; }],
      ["the generation expired", (rel: ReturnType<typeof releaseWorld>["rel"]) => { rel.live = (_task, _action) => ({ applies: true, ok: false, why: "the release approval expired" }); }],
      ["the tip moved", (rel: ReturnType<typeof releaseWorld>["rel"]) => { rel.tipSha = "1".repeat(40); rel.tipTask = gateTaskId("0.9.52", "1".repeat(40)); }],
    ])("%s: the release stops before anything deploys", async (_name, spoil) => {
      const dir = stateDir();
      const { s, adapters, rel } = releaseWorld();
      // Carried to NEXT during the check wait, then the authority is spoiled before the carried result is acted on.
      let moved = false;
      s.onSleep.unshift(state => {
        if (!moved && state.gate.approval !== null && state.gate.result === null && rel.tasks.size > 0) { moved = true; moveTo(state, NEXT); }
        else if (moved && state.gate.approval?.basis === "carried" && state.gate.result === null) spoil(rel);
      });
      const outcome = await runRelease(options(dir), adapters);
      expect(outcome.ok).toBe(false);
      expect(s.calls).not.toContain("deploy");
      expect(s.calls).not.toContain("complete");
    });
  });

  describe("attack 11: every outcome of a deploy or merge is recovered", () => {
    /** A release stopped at `step` with one operation in `state`; resuming reconciles it before anything new. */
    const resumed = async (kind: "deploy" | "merge", state: "reserved" | "running" | "unknown", world: (w: ReturnType<typeof releaseWorld>) => void) => {
      const dir = stateDir();
      const w = releaseWorld();
      // Run to CI, then stop: the authority is held, the deploy done.
      w.s.checks.set(SHA, []);
      const first = await runRelease(options(dir, { limits: { ci: 1 } }), w.adapters);
      expect(first).toMatchObject({ ok: false, step: "ci" });
      w.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
      const op = { id: `${kind}-x`, kind, state, candidate: SHA, externalRef: null, reservedAt: new Date(w.s.now - 60 * 60_000).toISOString() };
      w.rel.ops.set(op.id, op);
      if (kind === "merge") w.rel.state = "merge-reserved";
      world(w);
      const second = await runRelease(options(dir), w.adapters);
      return { w, second, op: w.rel.ops.get(op.id)! };
    };
    test("deploy, reserved and never started: failed", async () => {
      const { op } = await resumed("deploy", "reserved", () => {});
      expect(op.state).toBe("failed");
    });
    test("deploy, outcome unknown with the services on the candidate (the answer lost): succeeded", async () => {
      const { op } = await resumed("deploy", "unknown", () => {});
      expect(op.state).toBe("succeeded");
    });
    test("deploy, outcome unknown with the services elsewhere: recovered, failed", async () => {
      const { op } = await resumed("deploy", "running", w => { w.s.installed = { ...w.s.installed, services: [OLD] }; });
      expect(op.state).toBe("failed");
    });
    test("merge, reserved and the PR still open at the same head: failed, back to deploying, then merged once", async () => {
      const { op, second, w } = await resumed("merge", "reserved", () => {});
      expect(op.state).toBe("failed");
      expect(second).toMatchObject({ ok: true });
      expect(w.s.calls.filter(one => one === "merge")).toHaveLength(1);
    });
    test("merge, outcome unknown and the PR merged from the gated head (the answer lost): succeeded, never merged twice", async () => {
      const { op, w } = await resumed("merge", "unknown", w => { w.s.pr = { ...w.s.pr, state: "merged", mergeCommit: MERGE }; w.s.trees.set(MERGE, TREE); });
      expect(op).toMatchObject({ state: "succeeded", externalRef: MERGE });
      expect(w.s.calls).not.toContain("merge");
    });
    test("merge, outcome unknown and the PR closed some other way: the release stops for a person", async () => {
      const { op, second } = await resumed("merge", "unknown", w => { w.s.pr = { ...w.s.pr, state: "closed" }; });
      expect(op.state).toBe("unknown");
      expect(second).toMatchObject({ ok: false, reason: "merge-unknown" });
    });
  });
});

describe("toolroll release: Codex review round 1", () => {
  test("finding 3: two runs of the same journal hold the release under different owners", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    s.checks.set(SHA, []);
    expect(await runRelease(options(dir, { limits: { ci: 1 } }), adapters)).toMatchObject({ ok: false, step: "ci" });
    expect(await runRelease(options(dir, { limits: { ci: 1 } }), adapters)).toMatchObject({ ok: false, step: "ci" });
    expect(new Set(rel.owners).size).toBe(2);
  });

  test("finding 3 (round 2 probe): a merge started 11 minutes ago by a process still alive is never declared failed", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    w.s.checks.set(SHA, []);
    expect(await runRelease(options(dir, { limits: { ci: 1 } }), w.adapters)).toMatchObject({ ok: false, step: "ci" });
    // Invocation A started the merge and paused; B takes over eleven minutes later, with CI now failing.
    w.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map((run, i) => i === 0 ? { ...run, conclusion: "failure" } : run));
    w.rel.state = "merge-reserved";
    w.rel.ops.set("merge-y", { id: "merge-y", kind: "merge", state: "running", candidate: SHA, externalRef: null, reservedAt: new Date(w.s.now - 11 * 60_000).toISOString(), issuerGone: false });
    expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: false, reason: "operation-in-flight" });
    expect(w.rel.ops.get("merge-y")?.state).toBe("running");
    // Nothing was revoked or reopened under it, and nothing merged.
    expect(w.rel.state).toBe("merge-reserved");
    expect(w.rel.approvalsNeeded).toEqual([]);
    expect(w.s.calls).not.toContain("merge");
  });

  test("finding 3 (round 2): once the merge's process is proven gone and the PR is still open, it is failed and merged once", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    w.s.checks.set(SHA, []);
    expect(await runRelease(options(dir, { limits: { ci: 1 } }), w.adapters)).toMatchObject({ ok: false, step: "ci" });
    w.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    w.rel.state = "merge-reserved";
    w.rel.ops.set("merge-y", { id: "merge-y", kind: "merge", state: "running", candidate: SHA, externalRef: null, reservedAt: new Date(w.s.now).toISOString(), issuerGone: true });
    expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: true });
    expect(w.rel.ops.get("merge-y")?.state).toBe("failed");
    expect(w.s.calls.filter(one => one === "merge")).toHaveLength(1);
  });

  test("finding 3 (round 2): a person's direct deploy is settled only when its process, pause and journal say it ended", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    w.s.checks.set(SHA, []);
    expect(await runRelease(options(dir, { limits: { ci: 1 } }), w.adapters)).toMatchObject({ ok: false, step: "ci" });
    w.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    w.s.installed = { ...w.s.installed, services: [OLD] };
    w.rel.ops.set("deploy-d", { id: "deploy-d", kind: "deploy", state: "running", candidate: SHA, externalRef: null, reservedAt: new Date(w.s.now).toISOString(), direct: true, issuerGone: true, stage: "/stage/d" });
    let idle = false;
    const asked: (string | null)[] = [];
    w.adapters.toolroll.deploymentIdle = async stage => { asked.push(stage); return idle; };
    expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: false, reason: "deploy-recovery" });
    expect(w.rel.ops.get("deploy-d")?.state).toBe("running");
    expect(asked).toEqual(["/stage/d"]);
    // Its issuer still alive: nothing is asked or settled.
    w.rel.ops.set("deploy-d", { ...w.rel.ops.get("deploy-d")!, issuerGone: false });
    expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: false, reason: "operation-in-flight" });
    expect(asked).toHaveLength(1);
    // Gone, and nothing half done: failed.
    w.rel.ops.set("deploy-d", { ...w.rel.ops.get("deploy-d")!, issuerGone: true });
    idle = true;
    await runRelease(options(dir), w.adapters);
    expect(w.rel.ops.get("deploy-d")?.state).toBe("failed");
  });

  test("finding 4: a CI failure after the deploy needs a person's fresh approval, even on the same commit", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map((run, i) => i === 0 ? { ...run, conclusion: "failure" } : run));
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed" });
    expect(rel.approvalsNeeded).toHaveLength(1);
    expect(rel.state).toBe("revoked");
    // CI turns green: resuming still doesn't merge under the old approval.
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed" });
    expect(s.calls).not.toContain("merge");
    // --new files the same commit for a person again, as a fresh task.
    const filed: string[] = [];
    const fileGate = adapters.toolroll.fileGate;
    adapters.toolroll.fileGate = async input => { filed.push(input.taskId); return fileGate(input); };
    await runRelease(options(dir, { fresh: true, limits: { approval: 1 } }), adapters);
    expect(filed).toEqual([`${gateTaskId("0.9.52", SHA)}-2`]);
  });

  test("a pass an earlier failure stands against: --new on the same commit is a new task for a person, as the message says", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    adapters.release!.standing = async () => ({ ok: false, why: "an earlier check of this commit (run 7) failed", retried: [] });
    const stopped = await runRelease(options(dir), adapters);
    expect(stopped).toMatchObject({ ok: false, reason: "check-failed", message: expect.stringContaining("--new") });
    const first = stopped.journal!.task.id;
    const filed: string[] = [];
    const fileGate = adapters.toolroll.fileGate;
    adapters.toolroll.fileGate = async input => { filed.push(input.taskId); return fileGate(input); };
    await runRelease(options(dir, { fresh: true, limits: { approval: 1 } }), adapters);
    expect(filed).toEqual([`${first}-2`]);
    expect(s.calls).not.toContain("merge");
  });

  test("--new on a new commit after a stopped check keeps its ordinary task", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    adapters.release!.standing = async () => ({ ok: false, why: "an earlier check of this commit (run 7) failed", retried: [] });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "check-failed" });
    s.branchHead = OTHER; s.pr.head = OTHER; s.trees.set(OTHER, TREE);
    const filed: string[] = [];
    const fileGate = adapters.toolroll.fileGate;
    adapters.toolroll.fileGate = async input => { filed.push(input.taskId); return fileGate(input); };
    await runRelease(options(dir, { fresh: true, limits: { approval: 1, ci: 1 } }), adapters);
    expect(filed.every(id => id === gateTaskId("0.9.52", OTHER))).toBe(true);
  });

  test("security review: --new after a CI failure files an id that never existed, never a task whose approval stands", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map((run, i) => i === 0 ? { ...run, conclusion: "failure" } : run));
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed" });
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    // `<base>-2` already exists, approved, and its approval still stands under the release.
    const standing = `${gateTaskId("0.9.52", SHA)}-2`;
    const approvedGate = { exists: true, candidate: SHA, scopeDigest: DIGEST, approval: { by: "alex", at: new Date(s.now).toISOString(), digest: DIGEST, basis: "person", role: "approver", active: true }, result: null, failed: null, completion: null };
    const gate = adapters.toolroll.gate;
    adapters.toolroll.gate = async id => (id === standing ? structuredClone(approvedGate) as never : gate(id));
    rel.live = taskId => (taskId === standing ? { applies: true, ok: true, why: null } : { applies: true, ok: false, why: "revoked" });
    const filed: string[] = [];
    const fileGate = adapters.toolroll.fileGate;
    adapters.toolroll.fileGate = async input => { filed.push(input.taskId); return fileGate(input); };
    await runRelease(options(dir, { fresh: true, limits: { approval: 1 } }), adapters);
    expect(filed).toEqual([`${gateTaskId("0.9.52", SHA)}-3`]);
    expect(s.calls).not.toContain("merge");
  });

  test("security review: when the release's approval can't be stopped after a CI failure, the release fails closed", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map((run, i) => i === 0 ? { ...run, conclusion: "failure" } : run));
    adapters.release!.needsApproval = async () => false;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "lease" });
    expect(s.calls).not.toContain("merge");
    // The journal still says a person must approve again: resuming refuses.
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed" });
    expect(s.calls).not.toContain("merge");
  });
});

describe("toolroll release: a regated check of the same approved commit (2026-10-27)", () => {
  /** The check's own build commit: exactly the candidate's tree. */
  const BUILT = "7".repeat(40);
  /** A release whose first check (run 3251) failed on a flaky test, stopped at check. */
  const failedOnce = async (withAuthority: boolean) => {
    const dir = stateDir();
    const w = withAuthority ? releaseWorld() : world();
    const { s, adapters } = w;
    s.trees.set(BUILT, TREE);
    let failed = false;
    s.onSleep.unshift(state => {
      if (!failed && state.gate.approval !== null && state.gate.result === null) { failed = true; state.gate.result = { run: 3251, head: BUILT, check: "failed", level: "full", receipt: "r-3251", worktree: "/w/3251" }; }
    });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "check", reason: "check-failed" });
    return { dir, s, adapters };
  };
  const passes = (state: ReturnType<typeof world>["s"]) => {
    state.gate.pending = false;
    state.gate.result = { run: 3252, head: BUILT, check: "passed", level: "full", receipt: "r-3252", worktree: "/w/3252" };
  };

  test.each([false, true])("fail, regate, pass: the release resumes on the rerun's result with no new approval (release authority: %s)", async withAuthority => {
    const { dir, s, adapters } = await failedOnce(withAuthority);
    const approvedAt = s.gate.approval!.at;
    // `task regate`: the same candidate, scope and approval; the task is queued again.
    s.gate.pending = true;
    s.onSleep.push(state => { if (state.gate.pending === true) passes(state); });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    const journal = readJournal(journalFile(dir, "toolroll/simplify-release"))!;
    expect(journal).toMatchObject({ step: "done", candidate: { sha: SHA, tree: TREE }, task: { scopeDigest: DIGEST }, check: { run: 3252, receipt: "r-3252", head: BUILT } });
    expect(s.gate.approval?.at).toBe(approvedAt);
    expect(s.calls.filter(one => one === "fileGate")).toHaveLength(1);
    expect(s.gate.completion?.digest).toBe("r-3252");
    expect(s.commits.get(NEW)).toBe(BUILT);
  });

  test("attack: the failed run's result is never used after a regate; with no rerun on its way it still stops the release", async () => {
    const { dir, s, adapters } = await failedOnce(false);
    // Resumed with nothing queued: the old failure stands.
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "check-failed" });
    // Queued again but the rerun never finishes: the release waits out its limit; nothing completes or deploys.
    s.gate.pending = true;
    expect(await runRelease(options(dir, { limits: { check: 5 } }), adapters)).toMatchObject({ ok: false, step: "check", reason: "timeout" });
    expect(s.calls).not.toContain("complete");
    expect(s.calls).not.toContain("deploy");
  });

  test.each([
    ["the candidate was rewritten to the build commit (the 0.9.73 regate)", (state: ReturnType<typeof world>["s"]) => { state.gate.candidate = BUILT; }],
    ["the scope was re-proposed under new words", (state: ReturnType<typeof world>["s"]) => { state.gate.scopeDigest = DIGEST2; }],
  ])("attack: a regate where %s still refuses", async (_name, spoil) => {
    const { dir, s, adapters } = await failedOnce(true);
    spoil(s);
    s.gate.pending = true;
    s.onSleep.push(state => { if (state.gate.pending === true) passes(state); });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "scope-changed" });
    expect(s.calls).not.toContain("deploy");
  });

  test("attack: a passing rerun whose build commit holds other files is not the release", async () => {
    const { dir, s, adapters } = await failedOnce(true);
    s.trees.set(NEXT, TREE2);
    s.gate.pending = true;
    s.onSleep.push(state => { if (state.gate.pending === true) { passes(state); state.gate.result!.head = NEXT; } });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "drift" });
    expect(s.calls).not.toContain("complete");
  });
});

/**
 * Releases that approve themselves when green (docs/plans/auto-approve-green.md), through the state machine: a release
 * world whose plane can seal `auto-check` and `auto-green`. The plane's own proofs are tested on a real store in
 * test/attacks/auto-approve-green.test.ts; here the coordinator's order, stops and words.
 */
function autoWorld(options: { setting?: boolean; authorize?: string; approve?: string } = {}) {
  const w = releaseWorld();
  const { s, adapters, rel } = w;
  const plane = { setting: options.setting ?? true, authorizations: 0, approvals: 0, gaveUp: [] as string[], released: [] as string[], checkFailed: [] as string[], held: null as string | null };
  const at = () => new Date(s.now).toISOString();
  adapters.release!.auto = {
    setting: async () => plane.setting,
    authorizeCheck: async () => {
      plane.authorizations += 1;
      if (!plane.setting) return { ok: false, why: "this project's releases aren't approved automatically" };
      if (options.authorize !== undefined) return { ok: false, why: options.authorize };
      s.gate.approval = { by: "alex", at: at(), digest: DIGEST, basis: "auto-check", role: "approver", active: true, person: { ok: false, why: "approved automatically, not by a person" } };
      return { ok: true };
    },
    checking: async () => plane.setting && s.gate.approval?.basis === "auto-check" ? { ok: true } : { ok: false, why: "approving releases automatically was turned off" },
    approve: async input => {
      plane.approvals += 1;
      const ci = checksVerdict(s.checks.get(input.candidate) ?? [], REQUIRED_PR_CHECKS);
      const why = !plane.setting ? "approving releases automatically was turned off" : options.approve ?? (ci.state !== "passed" ? "CI: a required check didn't pass" : null);
      if (why !== null) { s.gate.approval = null; return { ok: false, why }; }
      s.gate.approval = { by: "alex", at: at(), digest: DIGEST, basis: "auto-green", role: "approver", active: true, person: { ok: false, why: "approved automatically, not by a person" } };
      rel.tasks.add(input.taskId); rel.tipTask = input.taskId;
      s.calls.push("autoGreen");
      return { ok: true, by: "alex", at: at(), ci: REQUIRED_PR_CHECKS.map((name, i) => ({ id: 100 + i, name })) };
    },
    giveUp: async (_task, why) => { plane.gaveUp.push(why); if (s.gate.approval?.basis === "auto-check" || s.gate.approval?.basis === "auto-green") s.gate.approval = null; },
    released: async (_task, tag) => { plane.released.push(tag); },
    holdPublish: async (_task, why) => { plane.held = why; },
    publishHeld: async () => plane.held,
    checkFailed: async (_task, why) => { plane.checkFailed.push(why); },
  };
  // The live predicate also asks the setting for an automatic anchor (scope.ts releaseApprovalOf).
  rel.live = (taskId, action) => {
    if (!rel.tasks.has(taskId)) return { applies: false, ok: false, why: null };
    if (s.gate.approval?.basis === "auto-green" && !plane.setting) return { applies: true, ok: false, why: "the release approval no longer stands: approving releases automatically was turned off" };
    if (rel.state === "revoked") return { applies: true, ok: false, why: "the release was stopped" };
    const states: Record<string, string[]> = { dispatch: ["open"], complete: ["open"], deploy: ["open", "deploying"], merge: ["deploying", "merge-reserved"] };
    return states[action]!.includes(rel.state) ? { applies: true, ok: true, why: null } : { applies: true, ok: false, why: `the release is ${rel.state}` };
  };
  return { ...w, plane };
}

describe("toolroll release: approve automatically when checks pass", () => {
  test.each(["same base", "different base"])("Mac skips at the CI hold and automatic approval use the task's PR and sealed base: %s", kind => {
    const pkg = (version: string) => JSON.stringify({ name: "fixture-app", version });
    const f = autoApproval.open({ files: { "package.json": pkg("0.9.70") }, candidate: { "package.json": pkg("0.9.71") } });
    const ci = autoApproval.green(f.approved);
    const proof = { only: true as const, pr: 240, base: f.base, head: f.approved };
    const checks = ci.runs.map(run => ({ ...run, workflow: 1 }));
    const runs = [...checks, { ...checks[0]!, id: 2000, name: "engine · darwin-arm64", conclusion: "skipped" }];
    const task = { taskId: f.taskId, candidate: f.approved, now: autoApproval.LATER };
    holdApprovalForCi(f.store, task);
    const lift = (pr: number) => liftCiHold(f.store, { ...task, ask: false, ci: { ...ci, runs, releaseFiles: { ...proof, pr } } });
    expect(lift(241)).toMatchObject({ ok: false, why: expect.stringContaining("skipped") });
    expect(lift(proof.pr)).toEqual({ ok: true });
    expect(autoApproval.authorize(f).ok).toBe(true);
    const base = kind === "same base" ? f.base : OTHER;
    const result = autoApproval.seal(f, autoApproval.check(f), { ...ci, runs, releaseFiles: { ...proof, base } });
    expect(result).toMatchObject(kind === "same base" ? { ok: true } : { ok: false, why: expect.stringContaining("skipped") });
  });

  test.each([false, true])("branch release rechecks a Mac skip through merge and publication (automatic %s)", async automatic => {
    const { s, adapters } = autoWorld({ setting: automatic });
    const checks = adapters.github.checks.bind(adapters.github);
    adapters.github.checks = async (...args) => {
      const runs = await checks(...args);
      if (args[1] === SHA) {
        for (const run of runs) run.workflow = 1;
        runs.push({ ...runs[0]!, id: 700, name: "engine · darwin-arm64", conclusion: "skipped" });
      }
      return runs;
    };
    adapters.github.releaseFiles = async (_repo, pr, head, merge) => {
      if (pr !== s.pr.number || head !== SHA || merge !== (s.calls.includes("merge") ? MERGE : null)) throw new Error("wrong pull request");
      return { only: true, pr, base: s.main, head };
    };
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.tags.get("v0.9.52")).toBe(MERGE);
  });

  test("no person approves: auto-check lets the check run, auto-green seals after it passed, and the owner is told", async () => {
    const dir = stateDir();
    const { s, adapters, plane } = autoWorld();
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: true });
    expect(s.calls).toEqual(["fileGate", "autoGreen", "complete", "deploy", "switchLinks", "merge", "deleteBranch", "createTag", "propose", "brewMerge"]);
    expect(s.gate.approval).toMatchObject({ basis: "auto-green" });
    expect(plane).toMatchObject({ authorizations: 1, approvals: 1, gaveUp: [], released: ["v0.9.52"] });
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({ step: "done", auto: { state: "approved", ci: REQUIRED_PR_CHECKS.map((_, i) => 100 + i) }, approval: { by: "alex (automatic)" } });
    expect(s.said).toContain(`  Approved automatically: CI and the release check passed on ${SHA.slice(0, 7)}`);
  });

  test("with the setting off the release waits for a person, as before", async () => {
    const { s, adapters, plane } = autoWorld({ setting: false });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.gate.approval).toMatchObject({ basis: "password" });
    expect(plane).toMatchObject({ authorizations: 0, approvals: 0, released: [] });
  });

  test("a refused auto-check asks a person, tells the owner, and the person's yes releases it", async () => {
    const { s, adapters, plane } = autoWorld({ authorize: "the scope can't be approved automatically" });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.gate.approval).toMatchObject({ basis: "password" });
    expect(plane).toMatchObject({ approvals: 0, gaveUp: ["the scope can't be approved automatically"], released: [] });
    expect(s.calls).not.toContain("autoGreen");
  });

  test.each([
    ["red CI at the seal", (w: ReturnType<typeof autoWorld>) => { w.s.onSleep.push(state => { if (state.gate.result !== null) state.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map((run, i) => i === 0 ? { ...run, conclusion: "failure" } : run)); }); }, "CI: a required check didn't pass"],
    ["a plane refusal (a CI definition changed)", () => {}, ".github/workflows/ci.yml changed (it configures CI or agents)"],
  ])("%s stops at approval for a person; nothing deploys; a person's yes then uses the same passing check", async (_name, spoil, why) => {
    const dir = stateDir();
    const w = autoWorld(why.startsWith(".github") ? { approve: why } : {});
    const { s, adapters, plane } = w;
    const person = s.onSleep[0]!;
    s.onSleep = [state => { if (state.gate.approval !== null && state.gate.result === null) person(state); }];
    spoil(w);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "approval", reason: "approval", message: expect.stringContaining(`Not approved automatically: ${why}`) });
    expect(s.calls).toEqual(["fileGate"]);
    expect(plane.gaveUp).toEqual([why]);
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({ step: "approval", auto: { state: "refused", why } });
    // CI green again and the person approves: the journal asks a person, never the plane again, and the check stands.
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    s.onSleep = [person];
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.gate.approval).toMatchObject({ basis: "password" });
    expect(plane).toMatchObject({ authorizations: 1, approvals: 1, released: [] });
  });

  test("failure classes: confirmed infrastructure is checked again under the same approval, and its pass approves itself", async () => {
    const dir = stateDir();
    const { s, adapters, plane } = autoWorld();
    const asked: string[] = [];
    // The plane (check-failure.ts) classifies from its own records: here, Toolroll's own shutdown stopped run 2757.
    adapters.release!.recheck = async task => { asked.push(task); s.gate.pending = true; return { action: "rerun", why: "Toolroll's own shutdown stopped the check before it finished" }; };
    adapters.release!.standing = async () => ({ ok: true, retried: [] });
    s.onSleep = [state => {
      if (state.gate.approval !== null && state.gate.result === null) state.gate.result = { run: 2757, head: SHA, check: "failed", level: "full", receipt: RECEIPT, worktree: "/w" };
      // The rerun the plane queued finishes and passes.
      else if (state.gate.pending === true) { state.gate.pending = false; state.gate.result = { run: 2758, head: SHA, check: "passed", level: "full", receipt: RECEIPT, worktree: "/w" }; }
    }];
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(asked).toEqual([gateTaskId("0.9.52", SHA)]);
    expect(s.said.join("\n")).toContain("Toolroll confirmed it as its own infrastructure, so the check runs again");
    expect(plane).toMatchObject({ approvals: 1, checkFailed: [], released: ["v0.9.52"] });
  });

  test.each([
    ["deterministic", "src/index.test.ts failed", "fix the branch, then release the new commit with `toolroll release"],
    ["unknown", "the check exited 1 with no failing test identified", "a pass then doesn't erase this failure: a person decides"],
    ["agent-behaviour", "app real-model journey group lead failed", "never rerun until they pass, so a person decides"],
  ] as const)("failure classes: a %s failure stops with the truth about what happens next; nothing reruns it", async (kind, why, words) => {
    const dir = stateDir();
    const { s, adapters, plane } = autoWorld();
    adapters.release!.recheck = async () => ({ action: "stop", class: kind, why });
    s.onSleep = [state => { if (state.gate.approval !== null && state.gate.result === null) state.gate.result = { run: 2757, head: SHA, check: "failed", level: "full", receipt: RECEIPT, worktree: "/w" }; }];
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "check", reason: "check-failed", message: expect.stringContaining(why) });
    expect(outcome.ok ? "" : outcome.message).toContain(words);
    expect(plane).toMatchObject({ approvals: 0, checkFailed: [expect.stringContaining(why)] });
  });

  test("failure classes: a pass after a failure that wasn't infrastructure doesn't stand (a diagnostic rerun erases nothing)", async () => {
    const dir = stateDir();
    const { s, adapters, plane } = autoWorld({ setting: false });
    adapters.release!.standing = async () => ({ ok: false, why: "an earlier check of this commit (run 2757) failed: src/index.test.ts failed (a failure in the code or its tests: fix the branch). A later pass doesn't erase it, so a person decides", retried: [] });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "check", reason: "check-failed", message: expect.stringContaining("A later pass doesn't erase it") });
    expect(s.calls).not.toContain("deploy");
    expect(plane.approvals).toBe(0);
  });

  test("a journey that passed only on its retry is said, never silently part of a person's pass", async () => {
    const { s, adapters } = autoWorld({ setting: false });
    adapters.release!.standing = async () => ({ ok: true, retried: ["app real-model journey group lead"] });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.said.join("\n")).toContain("passed, but only on a retry: app real-model journey group lead");
  });

  test("the setting lowered while the check runs: it doesn't approve, and a person is asked", async () => {
    const { s, adapters, plane } = autoWorld();
    const person = s.onSleep[0]!;
    s.onSleep = [state => { plane.setting = false; person(state); }];
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "approval", reason: "approval", message: expect.stringContaining("turned off") });
    expect(plane.approvals).toBe(0);
    expect(s.calls).toEqual(["fileGate"]);
  });

  test("the setting lowered after the automatic approval: the release stops before it deploys", async () => {
    const { s, adapters, plane } = autoWorld();
    const complete = adapters.toolroll.complete;
    adapters.toolroll.complete = async (task, receipt) => { plane.setting = false; return complete(task, receipt); };
    s.running = 1;
    s.onSleep.push(state => { state.running = 0; });
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "release", message: expect.stringContaining("turned off") });
    expect(s.calls).not.toContain("deploy");
    expect(s.calls).not.toContain("merge");
  });

  test("a CI failure after the deploy stops, tells the owner, and --new asks a person (never the plane) for the same commit", async () => {
    const dir = stateDir();
    const { s, adapters, rel, plane } = autoWorld();
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => s.calls.includes("deploy") && sha === SHA ? passing(REQUIRED_PR_CHECKS).map((run, i) => ({ id: i + 1, app: "github-actions", suite: 1, head: sha, ...run, ...(i === 0 ? { conclusion: "failure" } : {}) })) : ci(repo, sha);
    // Caught before the CLI names move (the re-read at the relink), not only at the ci step.
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "link", reason: "ci-failed" });
    expect(s.calls).not.toContain("switchLinks");
    expect(rel.approvalsNeeded).toHaveLength(1);
    expect(plane.gaveUp).toEqual([expect.stringContaining("after the deploy")]);
    expect(s.calls).not.toContain("merge");
    await runRelease(options(dir, { fresh: true, limits: { approval: 1 } }), adapters);
    expect(plane.authorizations).toBe(1);
  });

  const red = (sha: string, extra: Partial<CheckRun> = {}) => passing(REQUIRED_PR_CHECKS).map((run, i) => ({ id: i + 1, app: "github-actions", suite: 1, head: sha, ...run, ...(i === 0 ? { conclusion: "failure", ...extra } : {}) }));

  test("codex r1 #5: CI that turns red after the seal stops the release before it deploys, and revokes it", async () => {
    const dir = stateDir();
    const { s, adapters, rel, plane } = autoWorld();
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => s.calls.includes("autoGreen") && sha === SHA ? red(sha) : ci(repo, sha);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed", message: expect.stringContaining("Nothing was deployed") });
    expect(s.calls).toEqual(["fileGate", "autoGreen", "complete"]);
    expect(rel.approvalsNeeded).toEqual(["a pull request check failed before the deploy"]);
    expect(plane.gaveUp).toHaveLength(1);
  });

  test("codex r1 #5: a re-run left pending after the seal also stops it before the deploy", async () => {
    const { s, adapters } = autoWorld();
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => s.calls.includes("autoGreen") && sha === SHA
      ? [...await ci(repo, sha), { id: 99, app: "github-actions", suite: 1, head: sha, name: REQUIRED_PR_CHECKS[0], status: "in_progress", conclusion: null, workflowPath: ".github/workflows/ci.yml" }] : ci(repo, sha);
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
    expect(s.calls).not.toContain("deploy");
  });

  test("codex r1 #4: another app's later same-name success can't hide a GitHub Actions failure, for a person's release too", async () => {
    const { s, adapters } = autoWorld({ setting: false });
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => s.calls.includes("deploy") && sha === SHA
      ? [...red(sha), { id: 50, app: "some-other-app", suite: 9, head: sha, name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "success" }] : ci(repo, sha);
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "ci", reason: "ci-failed" });
    expect(s.calls).not.toContain("merge");
  });

  test("codex r1 #4: a check filed under another commit fails the verdict", async () => {
    const { s, adapters } = autoWorld({ setting: false });
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => s.calls.includes("deploy") && sha === SHA ? (await ci(repo, sha)).map(run => ({ ...run, head: OTHER })) : ci(repo, sha);
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "ci", reason: "ci-failed", message: expect.stringContaining("reported for") });
  });

  test("security scan: a build that failed before its check ends the automatic road (never counted as a flake retry)", async () => {
    const { s, adapters, plane } = autoWorld();
    s.onSleep = [state => { if (state.gate.approval !== null) state.gate.failed = "run 2757 ended error"; }];
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "check", reason: "check-failed" });
    expect(plane.checkFailed).toEqual([]);
    expect(plane.gaveUp).toEqual([expect.stringContaining("release build")]);
  });

  test("the retired design workflow has no advisory exception", () => {
    const CI_YML = ".github/workflows/ci.yml", RC_YML = ".github/workflows/release-candidate.yml", UI_YML = ".github/workflows/youiyoux.yml", UI = "youiyoux · UI drift";
    const all = (): CheckRun[] => REQUIRED_PR_CHECKS.map((name, i) => {
      const file = REQUIRED_PR_CHECKS_WORKFLOW[name], rc = file === RC_YML, jy = file === ".github/workflows/journeys.yml";
      return { id: 100 + i, name, status: "completed", conclusion: "success", app: "github-actions", head: SHA, suite: rc ? 6 : jy ? 7 : 5, workflow: rc ? 2 : jy ? 5 : 1, workflowPath: file };
    });
    const ui = (over: Partial<CheckRun>): CheckRun => ({ id: 300, name: UI, status: "completed", conclusion: "failure", app: "github-actions", head: SHA, suite: 9, workflow: 3, workflowPath: UI_YML, ...over });
    expect((REQUIRED_PR_CHECKS as readonly string[]).includes(UI)).toBe(false);
    for (const auto of [{}, { auto: true as const }]) {
      const verdict = (extra: CheckRun[]) => prChecksVerdict([...all(), ...extra], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW });
      expect(verdict([ui({})])).toMatchObject({ state: "failed" });
      expect(verdict([ui({ status: "in_progress", conclusion: null })])).toMatchObject({ state: "pending" });
      // The same name from another workflow or app is an ordinary check: it fails the verdict.
      expect(verdict([ui({ workflowPath: CI_YML, workflow: 1, suite: 5 })])).toMatchObject({ state: "failed" });
      expect(verdict([ui({ workflowPath: `${UI_YML}@evil.yml` })])).toMatchObject({ state: "failed" });
      expect(verdict([ui({ app: "some-app" })])).toMatchObject({ state: "failed" });
      // Leaving it out never stands in for a required check.
      expect(prChecksVerdict([...all().slice(1), ui({ conclusion: "success" })], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW })).toMatchObject({ state: "pending" });
    }
  });

  test("required journeys: core, flows and roadmap hold and fail a release from journeys.yml; the app lane is advisory from journeys-app.yml; a name from elsewhere still counts", () => {
    const CI_YML = ".github/workflows/ci.yml", RC_YML = ".github/workflows/release-candidate.yml", JOURNEYS_YML = ".github/workflows/journeys.yml", JOURNEYS_APP_YML = ".github/workflows/journeys-app.yml";
    const all = (extra: (name: string) => Partial<CheckRun> = () => ({})): CheckRun[] => REQUIRED_PR_CHECKS.map((name, i) => {
      const file = REQUIRED_PR_CHECKS_WORKFLOW[name], rc = file === RC_YML, jy = file === JOURNEYS_YML;
      return { id: 100 + i, name, status: "completed", conclusion: "success", app: "github-actions", head: SHA, suite: rc ? 6 : jy ? 7 : 5, workflow: rc ? 2 : jy ? 5 : 1, workflowPath: file, ...extra(name) };
    });
    for (const auto of [{}, { auto: true as const }]) {
      const verdict = (runs: CheckRun[]) => prChecksVerdict(runs, SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW });
      expect(verdict(all())).toMatchObject({ state: "passed" });
      for (const name of ["journeys · core (scripted)", "journeys · flows (scripted)", "journeys · roadmap (scripted)"]) {
        expect(REQUIRED_PR_CHECKS_WORKFLOW[name as typeof REQUIRED_PR_CHECKS[number]]).toBe(JOURNEYS_YML);
        expect(ADVISORY_PR_CHECKS[name]).toBeUndefined();
        expect(verdict(all(one => one === name ? { conclusion: "failure" } : {})), name).toMatchObject({ state: "failed" });
        expect(verdict(all(one => one === name ? { conclusion: "skipped" } : {})), name).toMatchObject({ state: "failed" });
        expect(verdict(all(one => one === name ? { status: "in_progress", conclusion: null } : {})), name).toMatchObject({ state: "pending" });
        // From ci.yml it never stands for the journeys.yml check.
        expect(verdict(all(one => one === name ? { workflowPath: CI_YML, workflow: 1, suite: 5 } : {})), name).toMatchObject({ state: "failed" });
        // Left out, the release waits for it.
        expect(verdict(all().filter(one => one.name !== name)), name).toMatchObject({ state: "pending" });
        // A passing lookalike from another app, beside the real one, is an ordinary check that fails the verdict; alone
        // it never stands for the required one.
        const lookalike = { ...all().find(one => one.name === name)!, id: 500, app: "some-app" };
        expect(verdict([...all(), { ...lookalike, conclusion: "failure" }]), name).toMatchObject({ state: "failed" });
        expect(verdict([...all().filter(one => one.name !== name), lookalike]), name).not.toMatchObject({ state: "passed" });
      }
      // The advisory app lane: failed, cancelled or running, the release stands on its required checks.
      const app = (over: Partial<CheckRun>): CheckRun => ({ id: 400, name: "journeys · app (scripted)", status: "completed", conclusion: "failure", app: "github-actions", head: SHA, suite: 8, workflow: 6, workflowPath: JOURNEYS_APP_YML, ...over });
      expect(ADVISORY_PR_CHECKS["journeys · app (scripted)"]).toBe(JOURNEYS_APP_YML);
      expect(verdict([...all(), app({})])).toMatchObject({ state: "passed", failures: [] });
      expect(verdict([...all(), app({ conclusion: "cancelled" })])).toMatchObject({ state: "passed", failures: [] });
      expect(verdict([...all(), app({ status: "in_progress", conclusion: null })])).toMatchObject({ state: "passed" });
      // The same name from another workflow or app is an ordinary check: it fails the verdict.
      expect(verdict([...all(), app({ workflowPath: CI_YML, workflow: 1, suite: 5 })])).toMatchObject({ state: "failed" });
      expect(verdict([...all(), app({ workflowPath: JOURNEYS_YML, workflow: 5, suite: 7 })])).toMatchObject({ state: "failed" });
      expect(verdict([...all(), app({ app: "some-app" })])).toMatchObject({ state: "failed" });
    }
  });

  test("only the optional iPhone app skip from GitHub Actions in ios.yml passes, and never over an earlier failure", () => {
    const app: CheckRun = { name: "App build (Simulator, unsigned)", head: SHA, app: "github-actions", workflowPath: ".github/workflows/ios.yml",
      id: 2, workflow: 3, suite: 4, status: "completed", conclusion: "skipped" };
    const earlier = { ...app, id: 1, conclusion: "failure" };
    for (const options of [{}, { auto: true as const }]) {
      const verdict = (change: Partial<CheckRun>) => prChecksVerdict([{ ...app, ...change }], SHA, [], options);
      for (const change of [{ workflowPath: ".github/workflows/ci.yml" }, { workflowPath: ".github/workflows/release-candidate.yml" },
        { name: app.name + " copy" }, { app: "other" }, { head: OTHER }, { conclusion: "failure" }, { conclusion: "cancelled" }, { conclusion: "stale" }]) {
        expect(verdict(change).state, JSON.stringify(change)).toBe("failed");
      }
      expect(verdict({ status: "in_progress", conclusion: null }).state).toBe("pending");
      expect(prChecksVerdict([app], SHA, [app.name], options).state).toBe("failed");
      expect(verdict({}).state).toBe("passed");
    }
    // A later skip proves nothing: it never replaces an attempt on this commit that failed or didn't finish.
    for (const options of [{}, { auto: true as const }]) {
      for (const change of [{}, { conclusion: "cancelled" }, { status: "in_progress", conclusion: null }, { workflowPath: ".github/workflows/ios-nightly.yml", workflow: 9 }]) {
        expect(prChecksVerdict([app, { ...earlier, ...change }], SHA, [], options).state, JSON.stringify(change)).toBe("failed");
      }
      for (const conclusion of ["success", "skipped"]) expect(prChecksVerdict([app, { ...earlier, conclusion }], SHA, [], options).state).toBe("passed");
      // On a release PR the core job runs swift test alone. Its success cannot replace a failed Debug build.
      const core = { ...app, id: 3, name: "Core tests (swift test)", conclusion: "success" };
      for (const change of [{ conclusion: "failure" }, { status: "in_progress", conclusion: null }]) {
        const old = { ...core, id: 1, suite: 2, ...change };
        expect(prChecksVerdict([app, core, old], SHA, [], options).state).toBe("failed");
      }
      expect(prChecksVerdict([app, core], SHA, [], options).state).toBe("passed");
      // In the release PR's own run no app was built, so a rerun that passes answers a failed swift test for a person.
      // An automatic approval still stops at any earlier failure.
      expect(prChecksVerdict([app, core, { ...core, id: 1, conclusion: "failure" }], SHA, [], options).state).toBe("auto" in options ? "failed" : "passed");
    }
  });

  test("test-matrix: a skipped required check never passes a release, and each name counts only from its own workflow", () => {
    const CI_YML = ".github/workflows/ci.yml", RC_YML = ".github/workflows/release-candidate.yml";
    // ci.yml's run is workflow 1 (suite 5); the release candidate workflow's pull request run is workflow 2 (suite 6).
    const all = (extra: (name: string) => Partial<CheckRun> = () => ({})): CheckRun[] => REQUIRED_PR_CHECKS.map((name, i) => {
      const file = REQUIRED_PR_CHECKS_WORKFLOW[name], rc = file === RC_YML, jy = file === ".github/workflows/journeys.yml";
      return { id: 100 + i, name, status: "completed", conclusion: "success", app: "github-actions", head: SHA, suite: rc ? 6 : jy ? 7 : 5, workflow: rc ? 2 : jy ? 5 : 1, workflowPath: file, ...extra(name) };
    });
    for (const auto of [{}, { auto: true as const }]) {
      expect(prChecksVerdict(all(), SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW })).toMatchObject({ state: "passed" });
      // A documentation-only pull request: the area lanes skipped. (Node 22 runs nightly and is no release requirement.)
      for (const skipped of ["linux fence · sandbox-runtime", "Windows Job Object containment", "git 2.41 · debian trixie"]) {
        expect(prChecksVerdict(all(name => name === skipped ? { conclusion: "skipped" } : {}), SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW }), skipped)
          .toMatchObject({ state: "failed", failed: [expect.stringContaining(`${skipped} (skipped: a release needs it run on this exact commit)`)] });
      }
      // Every pull request, release-* included (#657): release-candidate.yml's Node 22 jobs are skipped (they run nightly).
      // A skipped job that isn't required is neither pass nor failure, and a skipped earlier attempt is no failure either.
      const node22 = ["node 22 · engine · darwin-arm64", "node 22 · build · dist", "node 22 · ubuntu-latest", "node 22 · macos-latest"]
        .map((name, i): CheckRun => ({ id: 500 + i, name, status: "completed", conclusion: "skipped", app: "github-actions", head: SHA, suite: 6, workflow: 2, workflowPath: RC_YML }));
      expect(prChecksVerdict([...all(), ...node22], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW })).toMatchObject({ state: "passed", failures: [] });
      const first = REQUIRED_PR_CHECKS[0]!, earlier: CheckRun = { ...all().find(one => one.name === first)!, id: 50, conclusion: "skipped" };
      expect(prChecksVerdict([earlier, ...all(), ...node22], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW })).toMatchObject({ state: "passed" });
      // GitHub reports the skipped matrix once, before expanding it. Put the join last.
      const join = "node 24 · macos-latest";
      const mac = ["engine · darwin-arm64", "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/5"]
        .map((name, i): CheckRun => ({ id: 600 + i, name, status: "completed", conclusion: "skipped", app: "github-actions",
          head: SHA, suite: 5, workflow: 1, workflowPath: CI_YML }));
      const proof = { only: true as const, pr: 694, base: OTHER, head: SHA };
      const options = { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW, releaseFiles: proof };
      const candidate = [...mac, ...node22, ...all()];
      expect(prChecksVerdict(candidate, SHA, REQUIRED_PR_CHECKS, options)).toEqual({ state: "passed", failures: [] });
      expect(prChecksVerdict(candidate, SHA, REQUIRED_PR_CHECKS, { ...options, releaseFiles: undefined }).state).toBe("failed");
      for (const releaseFiles of [{ ...proof, head: OTHER }, { ...proof, base: "" }, { only: false as const, why: "not version-only" }]) {
        expect(prChecksVerdict(candidate, SHA, REQUIRED_PR_CHECKS, { ...options, releaseFiles }).state).toBe("failed");
      }
      const dynamic = { ...mac[1]!, name: "node ${{ matrix.node }} · macos shard ${{ matrix.shard }}/${{ matrix.total }}" };
      const renamed = [mac[0]!, dynamic, ...node22, ...all()];
      expect(prChecksVerdict(renamed, SHA, REQUIRED_PR_CHECKS, options).state).toBe("passed");
      expect(prChecksVerdict(renamed, SHA, REQUIRED_PR_CHECKS, { ...options, releaseFiles: undefined }).state).toBe("failed");
      for (const skip of [...mac, dynamic]) {
        const withSkip = (change: Partial<CheckRun>) => prChecksVerdict([{ ...skip, ...change }, ...all()], SHA, REQUIRED_PR_CHECKS, options);
        expect(withSkip({ workflowPath: CI_YML + "@refs/pull/694/merge" }).state).toBe("passed");
        for (const change of [{ app: "other" }, { head: OTHER }, { workflowPath: null }, { workflowPath: RC_YML },
          { workflowPath: ".github/workflows/else.yml" }, { workflowPath: CI_YML + "@evil.yml" }, { suite: null },
          { name: "node 24 · macos shard 1/5" }, { name: "node 24 · macos shard 1/3" }, { name: skip.name + " extra" }, { conclusion: "failure" }]) {
          expect(withSkip(change).state, JSON.stringify(change)).toBe("failed");
        }
        expect(prChecksVerdict([skip, ...all()], SHA, [...REQUIRED_PR_CHECKS, skip.name],
          { ...options, workflow: { ...REQUIRED_PR_CHECKS_WORKFLOW, [skip.name]: CI_YML } }).state).toBe("failed");
      }
      const withoutJoin = all().filter(run => run.name !== join);
      expect(prChecksVerdict([...mac, ...withoutJoin], SHA, REQUIRED_PR_CHECKS, options).state).toBe("failed");
      expect(prChecksVerdict([...mac, ...all()], SHA, REQUIRED_PR_CHECKS.filter(name => name !== join), options).state).toBe("failed");
      for (const workflow of [null, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
        const runs = candidate.map(run => run.workflow === 1 ? { ...run, workflow } : run);
        expect(prChecksVerdict(runs, SHA, REQUIRED_PR_CHECKS, options).state, String(workflow)).toBe("failed");
      }
      for (const change of [{ suite: 4 }, { workflow: 3 }, { conclusion: "skipped" },
        { conclusion: "failure" }, { head: OTHER }, { app: "other" }, { workflowPath: RC_YML }]) {
        const runs = all(name => name === join ? change : {});
        expect(prChecksVerdict([...mac, ...runs], SHA, REQUIRED_PR_CHECKS, options).state, JSON.stringify(change)).toBe("failed");
      }
      // A previous success in the same suite is no help when the latest attempt hasn't finished.
      const waiting = (runs: CheckRun[], status: string) => {
        expect(needsReleaseFiles(runs)).toBe(false);
        expect(prChecksVerdict(runs, SHA, REQUIRED_PR_CHECKS, { ...options, releaseFiles: undefined }))
          .toMatchObject({ state: "pending", waiting: expect.arrayContaining([`${join} (${status})`]) });
      };
      waiting([...mac, ...all(name => name === join ? { status: "in_progress" } : {})], "in_progress");
      for (const status of ["queued", "in_progress"]) {
        const rerun = { ...all().find(run => run.name === join)!, id: 800, status, conclusion: null };
        waiting([rerun, ...candidate], status);
        expect(prChecksVerdict([rerun, ...candidate], SHA, REQUIRED_PR_CHECKS, options))
          .toEqual({ state: "pending", waiting: [`${join} (${status})`] });
      }
      waiting([...mac, ...withoutJoin, { ...mac[0]!, name: "Linux shard", id: 802, status: "in_progress", conclusion: null }], "not started");
      waiting([...mac, ...withoutJoin.filter(run => run.name !== "node 24 · ubuntu-latest")], "not started");
      expect(prChecksVerdict([...mac, ...withoutJoin, { ...node22[0]!, id: 802, status: "queued", conclusion: null }], SHA, REQUIRED_PR_CHECKS, options).state).toBe("failed");
      expect(needsReleaseFiles([{ ...mac[0]!, id: 803, conclusion: "success" }, mac[0]!, ...all()])).toBe(false);
      expect(needsReleaseFiles([{ ...mac[0]!, suite: 4 }, ...all()])).toBe(false);
      expect(needsReleaseFiles(candidate)).toBe(true);
      // An extra skip in another workflow still refuses the release, even with a Node 22 name.
      expect(prChecksVerdict([...all(), { ...node22[0]!, workflowPath: CI_YML, workflow: 1, suite: 5 }], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW }))
        .toMatchObject({ state: "failed", failed: [expect.stringContaining("(skipped: a release needs it run on this exact commit)")] });
      expect(prChecksVerdict([...all(), { ...node22[0]!, name: "Windows Job Object containment · c2 × 20", workflowPath: ".github/workflows/windows.yml", workflow: 9, suite: 9 }], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW }))
        .toMatchObject({ state: "failed" });
      // A non-required job that ran and failed still fails the verdict.
      expect(prChecksVerdict([...all(), { ...node22[0]!, conclusion: "failure" }], SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW })).toMatchObject({ state: "failed" });
      // A required name from another workflow (Node 24 reported by the release candidate workflow) never stands for it.
      expect(prChecksVerdict(all(name => name === "node 24 · macos-latest" ? { workflowPath: RC_YML, workflow: 2, suite: 6 } : {}), SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW }))
        .toMatchObject({ state: "failed" });
      for (const suffix of ["@evil.yml", "@evil.yaml", "@evil.yml@main", "@evil.yml@refs/pull/258/merge", "@"]) {
        expect(prChecksVerdict(all(name => name === "node 24 · macos-latest" ? { workflowPath: `${CI_YML}${suffix}` } : {}), SHA, REQUIRED_PR_CHECKS, { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW }), suffix)
          .toMatchObject({ state: "failed" });
      }
      // A name the map doesn't know refuses rather than passing unchecked.
      expect(prChecksVerdict(all(), SHA, [...REQUIRED_PR_CHECKS, "extra"], { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW })).toMatchObject({ state: "pending" });
      expect(prChecksVerdict([...all(), { id: 300, name: "extra", status: "completed", conclusion: "success", app: "github-actions", head: SHA, suite: 5, workflow: 1, workflowPath: CI_YML }], SHA, [...REQUIRED_PR_CHECKS, "extra"], { ...auto, workflow: REQUIRED_PR_CHECKS_WORKFLOW }))
        .toMatchObject({ state: "failed", failed: [expect.stringContaining("extra (from .github/workflows/ci.yml, not a workflow this release knows for it)")] });
    }
  });

  test("prChecksVerdict: jobs by app, suite and name, judged by the latest attempt; failure classes only for an automatic approval", () => {
    const at = (id: number, conclusion: string | null, extra: Partial<CheckRun> = {}): CheckRun => ({ id, name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion, app: "github-actions", suite: 1, head: SHA, workflowPath: ".github/workflows/ci.yml", ...extra });
    const rest = passing(REQUIRED_PR_CHECKS.slice(1)).map((run, i) => ({ ...run, id: 100 + i, app: "github-actions", suite: 1, head: SHA }));
    const flaky = [at(1, "failure"), at(2, "failure"), at(3, "failure"), at(4, "success"), ...rest];
    expect(prChecksVerdict(flaky, SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "passed" });
    // An automatic approval: an earlier failure nothing shows as the runner's own is never tolerated, however few.
    expect(prChecksVerdict(flaky, SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("failed 3 times on this commit, and GitHub doesn't show")] });
    expect(prChecksVerdict([at(3, "failure"), at(4, "success"), ...rest], SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("failed once on this commit")] });
    // Confirmed infrastructure (GitHub's job record: no workflow step ran), at most two on the commit.
    const infra = (id: number) => at(id, "failure", { beforeTests: true });
    expect(prChecksVerdict([infra(2), infra(3), at(4, "success"), ...rest], SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "passed", failures: [{ id: 2 }, { id: 3 }] });
    expect(prChecksVerdict([infra(1), infra(2), infra(3), at(4, "success"), ...rest], SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("failed 3 times on this commit before the tests ran")] });
    // A candidate-written "infrastructure" label is no record: only the plane's beforeTests reading counts.
    expect(prChecksVerdict([at(3, "failure", { name: `${REQUIRED_PR_CHECKS[0]}`, conclusion: "infrastructure" }), at(4, "success"), ...rest], SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed" });
    // Two workflow runs of the same job: each must pass on its own latest attempt.
    expect(prChecksVerdict([at(1, "success"), at(2, "failure", { suite: 2 }), ...rest], SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "failed" });
    expect(prChecksVerdict([at(1, "success", { app: "other" }), ...rest], SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "failed" });
    expect(prChecksVerdict([at(1, "success", { suite: null }), ...rest], SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "failed" });
    expect(prChecksVerdict([at(1, "success", { id: null }), ...rest], SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "failed" });
    expect(prChecksVerdict(rest, SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "pending" });
  });

  test.each([true, false])("eval review 1 #4: a release (automatic=%s) doesn't merge once protection stops holding", async automatic => {
    const { s, adapters } = automatic ? autoWorld() : world();
    s.onSleep.push(state => { if (state.calls.includes("deploy")) state.upToDate = false; });
    s.upToDate = true;
    const at = adapters.github.upToDateRequired;
    adapters.github.upToDateRequired = async repo => s.calls.includes("deploy") ? { effective: false, missing: ["classic protection: \"Do not allow bypassing the above settings\" is off"], notYetRequired: [] } : at(repo);
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "merge", reason: "base-unprotected" });
    expect(s.calls).not.toContain("merge");
  });

  test("eval review 1 #3: a person's release says when its retry record can't be read, never that nothing was retried", async () => {
    const { s, adapters } = autoWorld({ setting: false });
    adapters.release!.standing = async () => ({ ok: true, retried: null });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.said).toContainEqual(expect.stringContaining("whether anything passed only on a retry is unknown"));
    expect(retriedInside(null)).toBeNull();
  });

  test("eval review 1 #1: a newer workflow run that renames or drops a job never erases its earlier failure", () => {
    const rest = passing(REQUIRED_PR_CHECKS).map((run, i) => ({ ...run, id: 100 + i, app: "github-actions", suite: 1, head: SHA, workflow: 1 }));
    // The Windows containment repeat: a failed "× 20" run, then an on-demand "× 1" dispatch of the same workflow passes.
    const repeat = (id: number, name: string, suite: number, conclusion: string, extra: Partial<CheckRun> = {}): CheckRun =>
      ({ id, name, status: "completed", conclusion, app: "github-actions", suite, head: SHA, workflow: 7, workflowPath: ".github/workflows/ci.yml", ...extra });
    const renamed = [...rest, repeat(200, "repeat × 20", 20, "failure"), repeat(201, "repeat × 1", 21, "success")];
    expect(prChecksVerdict(renamed, SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("repeat × 20 (failed once on this commit")] });
    // Dropped: the newer run of the workflow doesn't have the job at all.
    const dropped = [...rest, repeat(200, "repeat", 20, "failure"), repeat(201, "something else", 21, "success")];
    expect(prChecksVerdict(dropped, SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed" });
    // A person's release still sees it as a failure the history keeps.
    expect(prChecksVerdict(renamed, SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "passed", failures: [{ id: 200, name: "repeat × 20" }] });
    // A vanished job whose failure GitHub shows as the runner's own counts toward the candidate's infrastructure limit.
    const infra = [...rest, repeat(200, "a", 20, "failure", { beforeTests: true }), repeat(201, "b", 21, "failure", { beforeTests: true }), repeat(202, "c", 22, "failure", { beforeTests: true }), repeat(203, "d", 23, "success")];
    expect(prChecksVerdict(infra, SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("failed 3 times on this commit before the tests ran")] });
    expect(prChecksVerdict(infra.filter(one => one.id !== 202), SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "passed", failures: [{ id: 200 }, { id: 201 }] });
    // An older run's job still running is waited out by an automatic approval.
    expect(prChecksVerdict([...rest, repeat(200, "old", 20, null as unknown as string, { status: "in_progress" }), repeat(201, "new", 21, "success")], SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "pending" });
  });

  test("codex r2 #2: a resumed deploy (saved deploy, runtime rolled back) re-reads CI and doesn't deploy a red candidate", async () => {
    const dir = stateDir();
    const { s, adapters } = autoWorld();
    // The first deploy lands, then the coordinator stops before the services answer (as a crash during health would).
    let served = 0;
    const installed = adapters.toolroll.installed;
    adapters.toolroll.installed = async () => { const now = await installed(); return s.calls.includes("deploy") && served++ < 1000 ? { ...now, services: [OLD] } : now; };
    expect(await runRelease(options(dir, { limits: { deploy: 1 } }), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "timeout" });
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
    // The runtime was put back, CI turned red: the resume issues no second deploy.
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => sha === SHA ? red(sha) : ci(repo, sha);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
    expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
  });

  test("codex r2 #3: CI that stops passing after the merge holds the tag across invocations until a person lets it go on", async () => {
    const dir = stateDir();
    const { s, adapters, plane } = autoWorld();
    const ci = adapters.github.checks;
    let red_ = false;
    adapters.github.checks = async (repo, sha) => red_ && sha === SHA ? red(sha) : ci(repo, sha);
    const merge = adapters.github.merge;
    adapters.github.merge = async (...args) => { const merged = await merge(...args); red_ = true; return merged; };
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "tag", reason: "ci-failed" });
    expect(plane.held).toContain("stopped passing after the merge");
    // CI green again: the second invocation still tags nothing, publishes nothing, touches no Homebrew.
    red_ = false;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "tag", reason: "approval", message: expect.stringContaining("publish-ok") });
    expect(s.calls).not.toContain("createTag");
    // A person lets it go on (release-cli publish-ok): it finishes.
    plane.held = null;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(s.calls).toContain("createTag");
  });

  test("codex r2 #5: a person's release isn't revoked by an older failed run of a workflow a newer run replaced", async () => {
    const { s, adapters } = autoWorld({ setting: false });
    const ci = adapters.github.checks;
    adapters.github.checks = async (repo, sha) => sha !== SHA ? ci(repo, sha) : [
      // The PR workflow (workflow 1), matrix names and all, green.
      ...(await ci(repo, sha)).map(run => ({ ...run, workflow: 1 })),
      // macos.yml run by hand twice on this commit: the first run failed, the second (a newer suite) passed.
      { id: 500, name: "nightly macOS · node 22", status: "completed", conclusion: "failure", app: "github-actions", suite: 20, head: sha, workflow: 9 },
      { id: 600, name: "nightly macOS · node 22", status: "completed", conclusion: "success", app: "github-actions", suite: 21, head: sha, workflow: 9 },
    ];
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(s.calls).toContain("merge");
  });

  test("codex r2 #5: a required check must be green in its newest run; the classes count the superseded runs' failures", () => {
    const run = (id: number, suite: number, conclusion: string, name: string = REQUIRED_PR_CHECKS[0]): CheckRun => ({ id, name, status: "completed", conclusion, app: "github-actions", suite, head: SHA, workflow: 1, workflowPath: ".github/workflows/ci.yml" });
    const rest = REQUIRED_PR_CHECKS.slice(1).map((name, i) => run(100 + i, 3, "success", name));
    // Newest run red, older green: failed.
    expect(prChecksVerdict([run(1, 2, "success"), run(5, 3, "failure"), ...rest], SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "failed" });
    // Older runs red, newest green: passes for a person; with the cap, three failures across runs is too many.
    const history = [run(1, 1, "failure"), run(2, 2, "failure"), run(3, 2, "failure"), run(4, 3, "success"), ...rest];
    expect(prChecksVerdict(history, SHA, REQUIRED_PR_CHECKS)).toMatchObject({ state: "passed" });
    expect(prChecksVerdict(history, SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("failed 3 times")] });
    const infra = history.map(one => one.conclusion === "failure" ? { ...one, beforeTests: true } : one);
    expect(prChecksVerdict(infra, SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "failed", failed: [expect.stringContaining("failed 3 times on this commit before the tests ran")] });
    expect(prChecksVerdict(infra.slice(1), SHA, REQUIRED_PR_CHECKS, { auto: true })).toMatchObject({ state: "passed", failures: [{ id: 2 }, { id: 3 }] });
  });

  test("codex r2 #6: history that can't be read whole stops an automatic release, and leaves a person's alone", async () => {
    const auto = autoWorld();
    auto.s.ciComplete = false;
    expect(await runRelease(options(stateDir()), auto.adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed", message: expect.stringContaining("can't be read whole") });
    expect(auto.s.calls).not.toContain("deploy");
    const person = autoWorld({ setting: false });
    person.s.ciComplete = false;
    expect(await runRelease(options(stateDir()), person.adapters)).toMatchObject({ ok: true });
  });

  // pipeline-speed.md D2 and "Decision: a person's release asks during CI" (Alex, 2026-10-29): the gate files the task
  // while CI runs and the release check runs beside it. A person may approve meanwhile; the plane's automatic approval
  // waits for every check to pass, and nothing deploys, merges, tags or publishes before they do.
  const running = (names: readonly string[]): CheckRun[] => names.map(name => ({ name, status: "in_progress", conclusion: null }));
  const redCi = (): CheckRun[] => [...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }];
  const green = (state: { checks: Map<string, CheckRun[]> }) => checksVerdict(state.checks.get(SHA) ?? [], REQUIRED_PR_CHECKS).state === "passed";
  const ciAheadWorld = (setting: boolean) => {
    const w = autoWorld({ setting });
    w.s.gateSeesChecks = true;
    w.s.checks.set(SHA, running(REQUIRED_PR_CHECKS));
    const seen = { filedWhileRunning: false, checkedWhileRunning: false, sealedWhileRunning: false, irreversibleWhileRunning: [] as string[] };
    // The plane's "CI still running" note: recorded before filing, ended only on the plane's own reading of CI.
    const ciNote = { noted: null as string | null, notedBeforeFiling: false, lifts: [] as boolean[] };
    w.adapters.release!.auto!.ciRunning = async (_task, candidate) => { ciNote.noted = candidate; };
    w.adapters.release!.auto!.ciPassed = async (_task, candidate, ask) => {
      if (ciNote.noted === null) return { ok: true };
      if (checksVerdict(w.s.checks.get(candidate) ?? [], REQUIRED_PR_CHECKS).state !== "passed") return { ok: false, why: "CI hasn't finished" };
      ciNote.noted = null; ciNote.lifts.push(ask);
      return { ok: true };
    };
    const fileGate = w.adapters.toolroll.fileGate;
    w.adapters.toolroll.fileGate = async input => { seen.filedWhileRunning = !green(w.s); ciNote.notedBeforeFiling = ciNote.noted === SHA; return fileGate(input); };
    // The automatic seal and every irreversible step, watched: none may happen while CI isn't green on the commit.
    const approve = w.adapters.release!.auto!.approve;
    w.adapters.release!.auto!.approve = async input => { if (!green(w.s)) seen.sealedWhileRunning = true; return approve(input); };
    const deploy = w.adapters.toolroll.deploy, merge = w.adapters.github.merge, createTag = w.adapters.github.createTag;
    w.adapters.toolroll.deploy = async input => { if (!green(w.s)) seen.irreversibleWhileRunning.push("deploy"); return deploy(input); };
    w.adapters.github.merge = async (...args) => { if (!green(w.s)) seen.irreversibleWhileRunning.push("merge"); return merge(...args); };
    w.adapters.github.createTag = async (...args) => { if (!green(w.s)) seen.irreversibleWhileRunning.push("createTag"); return createTag(...args); };
    return { ...w, seen, ciNote };
  };
  const IRREVERSIBLE = ["deploy", "switchLinks", "merge", "deleteBranch", "createTag", "propose", "brewMerge"];

  test("pipeline-speed D2: the automatic road files and checks while CI runs, and seals only once CI passed", async () => {
    const { s, adapters, plane, seen } = ciAheadWorld(true);
    let after = 0;
    s.onSleep.push(state => {
      if (state.gate.result === null) return;
      if (!green(state)) seen.checkedWhileRunning = true;
      if (++after === 3) state.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(seen).toEqual({ filedWhileRunning: true, checkedWhileRunning: true, sealedWhileRunning: false, irreversibleWhileRunning: [] });
    expect(plane).toMatchObject({ approvals: 1, gaveUp: [] });
    expect(s.said).toContain(`  Pull request checks on ${SHA.slice(0, 7)} are still running: the release check runs beside them, and nothing deploys before they pass`);
    expect(s.calls.slice(0, 2)).toEqual(["fileGate", "autoGreen"]);
  });

  test("pipeline-speed D2: CI failing beside the check ends the automatic road, and the person's road refuses it too", async () => {
    const dir = stateDir();
    const { s, adapters, plane, seen } = ciAheadWorld(true);
    s.onSleep.push(state => { if (state.gate.result !== null) state.checks.set(SHA, redCi()); });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed", message: expect.stringContaining("Nothing was approved") });
    expect(plane.approvals).toBe(0);
    expect(seen.sealedWhileRunning).toBe(false);
    expect(plane.gaveUp).toEqual([expect.stringContaining("Pull request checks failed")]);
    expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({ step: "approval", auto: { state: "refused" }, ciAhead: true });
    // Run again: the person's road stops on the failed check before asking anyone.
    s.gate.approval = null;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "approval", reason: "ci-failed", message: expect.stringContaining("Nothing was deployed or merged") });
    expect(s.said.some(line => line.includes("needs your approval"))).toBe(false);
    expect(s.calls).toEqual(["fileGate"]);
  });

  test("the automatic road refusing with CI pending asks a person at once; nothing deploys before CI passes", async () => {
    const { s, adapters, plane, seen, ciNote } = ciAheadWorld(true);
    adapters.release!.auto!.authorizeCheck = async () => ({ ok: false, why: "its checks run unsandboxed" });
    let sleeps = 0, askedWhileRunning = false;
    s.onSleep.unshift(state => {
      if (s.said.some(line => line.includes("needs your approval")) && !green(state)) askedWhileRunning = true;
      if (++sleeps === 6) state.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
    });
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true });
    expect(ciNote.notedBeforeFiling).toBe(true);
    expect(plane).toMatchObject({ gaveUp: ["its checks run unsandboxed"], approvals: 0 });
    expect(askedWhileRunning).toBe(true);
    expect(s.said).toContain("  GitHub's checks are still running; nothing deploys until they pass.");
    expect(seen.irreversibleWhileRunning).toEqual([]);
    expect(ciNote.noted).toBeNull();
  });

  describe("a person's release asks during CI (Alex, 2026-10-29)", () => {
    test("filed and asked while CI runs; the check runs at once; nothing deploys until CI passes, then it proceeds", async () => {
      const dir = stateDir();
      const { s, adapters, seen, ciNote } = ciAheadWorld(false);
      let checkedWhileRunning = false, sleeps = 0, deployWaited = false;
      s.onSleep.push(state => {
        if (state.gate.result !== null && !green(state)) checkedWhileRunning = true;
        // Approved and checked while CI still runs; the release then waits before the deploy.
        if (state.gate.completion !== null && !green(state)) { deployWaited = true; if (++sleeps === 3) state.checks.set(SHA, passing(REQUIRED_PR_CHECKS)); }
      });
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
      expect(seen).toMatchObject({ filedWhileRunning: true, irreversibleWhileRunning: [] });
      expect(checkedWhileRunning && deployWaited).toBe(true);
      expect(ciNote).toMatchObject({ notedBeforeFiling: true, noted: null, lifts: [false] });
      expect(s.said).toContain("  GitHub's checks are still running; nothing deploys until they pass.");
      expect(s.said.findIndex(line => line.includes("needs your approval"))).toBeLessThan(s.said.findIndex(line => line.startsWith("• check")));
      expect(s.calls).toEqual(["fileGate", "complete", ...IRREVERSIBLE]);
      expect(readJournal(journalFile(dir, "toolroll/simplify-release"))).toMatchObject({ step: "done", ciAhead: false, ciBeforeDeploy: true });
    });

    test("approved before CI, the check passes, then CI fails: nothing is deployed, merged, tagged or published", async () => {
      const dir = stateDir();
      const { s, adapters } = ciAheadWorld(false);
      s.onSleep.push(state => { if (state.gate.completion !== null) state.checks.set(SHA, redCi()); });
      const outcome = await runRelease(options(dir), adapters);
      expect(outcome).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
      expect(outcome.ok === false && outcome.message).toContain("Nothing was deployed, merged, tagged or published");
      expect(outcome.ok === false && outcome.message).toContain(`The approval covers ${SHA.slice(0, 7)} only`);
      expect(s.calls).toEqual(["fileGate", "complete"]);
      // Rerunning with CI still red stops the same way; nothing irreversible, ever.
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
      for (const call of IRREVERSIBLE) expect(s.calls).not.toContain(call);
      expect(s.published).toBe(false);
      // The failed job rerun on GitHub and green: the same approval of the same commit goes on.
      s.checks.set(SHA, [...redCi(), ...passing([REQUIRED_PR_CHECKS[0]])]);
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
      expect(s.calls.filter(one => one === "deploy")).toHaveLength(1);
    });

    test.each([false, true])("CI green at the gate still blocks deploy after a failed rerun (resumed: %s)", async resumed => {
      const dir = stateDir();
      const { s, adapters } = world(resumed ? { crashAfter: "fileGate" } : {});
      s.gateSeesChecks = true;
      s.onSleep.push(state => {
        if (state.gate.result !== null) state.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }]);
      });
      if (resumed) expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "gate" });
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
      for (const call of IRREVERSIBLE) expect(s.calls).not.toContain(call);
    });

    test("CI that was green while asking but whose newer attempt fails before the deploy stops the release", async () => {
      const { s, adapters, ciNote } = ciAheadWorld(false);
      // Green by the approval, then a rerun of one job fails while the release check runs.
      s.onSleep.unshift(state => {
        if (state.gate.exists && state.gate.approval === null) state.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
        else if (state.gate.approval !== null) state.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS), { name: REQUIRED_PR_CHECKS[0], status: "completed", conclusion: "failure" }]);
      });
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
      expect(ciNote.lifts).toEqual([true]);
      for (const call of IRREVERSIBLE) expect(s.calls).not.toContain(call);
    });

    test("a check that never finishes keeps the deploy waiting until its limit, and nothing deploys", async () => {
      const { s, adapters, ciNote } = ciAheadWorld(false);
      const dir = stateDir();
      expect(await runRelease(options(dir, { limits: { ci: 1 } }), adapters)).toMatchObject({ ok: false, step: "deploy", reason: "timeout" });
      expect(s.calls).toEqual(["fileGate", "complete"]);
      // A note can survive a crash before its journal flags were saved. Green CI must reconcile the plane's note too.
      const journal = readJournal(journalFile(dir, "toolroll/simplify-release"))!;
      delete journal.ciAhead; delete journal.ciBeforeDeploy;
      writeJournal(journalFile(dir, "toolroll/simplify-release"), journal);
      s.checks.set(SHA, passing(REQUIRED_PR_CHECKS));
      expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
      expect(ciNote.noted).toBeNull();
    });

    test("a check that already failed at the gate still stops there: nothing filed, nobody asked", async () => {
      const { s, adapters } = ciAheadWorld(false);
      s.checks.set(SHA, redCi());
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "gate", reason: "ci-failed" });
      expect(s.calls).toEqual([]);
    });
  });
});

describe("toolroll release: GitHub's nightly lane debt (evals-nightly.md, part A2)", () => {
  test.each([
    { phase: "deploy" as const, before: [] as string[], never: ["deploy", "merge", "createTag"] },
    { phase: "merge" as const, before: ["deploy"], never: ["merge", "createTag"] },
    { phase: "tag" as const, before: ["deploy", "merge"], never: ["createTag"] },
  ])("debt at the $phase stops the release there, before anything is done; a later pass lets the rerun go on", async ({ phase, before, never }) => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    const asked: string[] = [];
    let held = true;
    adapters.release!.nightly = async input => {
      asked.push(input.phase);
      expect(input).toMatchObject({ candidate: s.pr.head, pr: s.pr.number });
      return held && input.phase === phase ? { ok: false, why: `GitHub's nightly failed "node 24 · macos-latest" on main at abc1234 (Oct 30, 06:17 UTC).`, warning: null } : { ok: true, warning: "GitHub nightly: couldn't be read (offline), last read 3 h ago. Not holding the release." };
    };
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "nightly-debt", step: phase });
    for (const call of before) expect(s.calls).toContain(call);
    for (const call of never) expect(s.calls).not.toContain(call);
    held = false;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(asked).toEqual(expect.arrayContaining(["deploy", "merge", "tag"]));
    expect(s.said.join("\n")).toContain("GitHub nightly: couldn't be read (offline)");
  });
});

describe("one-tap release approval: what the coordinator tells the plane (trusted-release-reports.md A5)", () => {
  /** The plane's side, recorded: what was told, in order. */
  const ready = (fail = false) => {
    const calls: string[] = [];
    const told = (line: string) => { calls.push(line); if (fail) throw new Error("the plane didn't answer"); };
    return { calls, adapter: {
      asked: async (taskId: string) => told(`asked:${taskId}`),
      ci: async (input: { taskId: string; state: string; runs: readonly CheckRun[] }) => told(`ci:${input.taskId}:${input.state}:${input.runs.length}`),
      stopped: async (input: { step: string; reason: string }) => told(`stopped:${input.step}:${input.reason}`),
      verified: async (input: { merge: string }) => told(`verified:${input.merge}`),
    } };
  };

  test("the gate's CI reading is kept once the task exists, the person is asked, and the verified merge is recorded", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    const r = ready();
    adapters.release!.ready = r.adapter;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    const task = s.gateId!;
    expect(r.calls.filter(line => !line.startsWith("ci:") || line.startsWith(`ci:${task}`))).toEqual(expect.arrayContaining([`ci:${task}:passed:${REQUIRED_PR_CHECKS.length}`, `asked:${task}`, `verified:${MERGE}`]));
    expect(r.calls.indexOf(`ci:${task}:passed:${REQUIRED_PR_CHECKS.length}`)).toBeLessThan(r.calls.indexOf(`asked:${task}`));
    expect(r.calls.filter(line => line.startsWith("stopped"))).toEqual([]);
  });

  test("a crash between filing and asking is healed by the next run, which asks once; the stop was told", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld({ crashAfter: "fileGate" });
    const r = ready();
    adapters.release!.ready = r.adapter;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "gate" });
    expect(r.calls.filter(line => line.startsWith("asked"))).toEqual([]);
    expect(r.calls).toContain("stopped:gate:error");
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(r.calls.filter(line => line.startsWith("asked"))).toEqual([`asked:${s.gateId}`]);
  });

  test("a plane that fails to answer never changes the release", async () => {
    const dir = stateDir();
    const { adapters } = releaseWorld();
    const r = ready(true);
    adapters.release!.ready = r.adapter;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
    expect(r.calls.some(line => line.startsWith("asked"))).toBe(true);
  });

  test("a person's release that stops at CI tells them which step and why", async () => {
    const dir = stateDir();
    const { s, adapters } = releaseWorld();
    const r = ready();
    adapters.release!.ready = r.adapter;
    s.gateSeesChecks = true;
    s.checks.set(SHA, [...passing(REQUIRED_PR_CHECKS.slice(1)), { name: REQUIRED_PR_CHECKS[0]!, status: "completed", conclusion: "failure" }]);
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "ci-failed" });
    expect(r.calls.filter(line => line.startsWith("stopped"))).toEqual(["stopped:gate:ci-failed"]);
    expect(r.calls.some(line => line.startsWith("asked"))).toBe(false);
  });
});

describe("toolroll release: early stop on refused check dispatch", () => {
  const firstPoll = T0 + 15_000;
  function attempt(verdict: "passed" | "failed" | "not-run" | "partial" | "unavailable" | null = "passed", split = false) {
    const { s, adapters } = releaseWorld();
    const store = openStore(":memory:"), root = stateDir(), repo = "/rv";
    const now = new Date(T0), taskId = gateTaskId("0.9.52", SHA);
    store.createTask({ id: taskId, title: "Release" }, now);
    const taskRef = store.lookupRef(taskId)!.id;
    store.placeTask(taskRef, repo, {}, now);
    store.setVerifyCommand({ repo, command: "true", timeoutMs: 60_000, approvedBy: "owner" }, now);
    function start(leaseId: string) {
      const run = store.startRun({ taskRef, leaseId, runner: "r", branch: "b", worktree: repo, now,
        route: { routeDigest: "legacy", phase: "build", provider: "claude", model: null, chosen: "legacy" } });
      store.stampRun(run, { scopeDigest: DIGEST, baseRevision: SHA });
      recordRunCheckLevel(store, { id: run, taskId, repo }, "full", "task", now);
      recordCheckAttempt(store, { run, mode: "full", authority: null, baseRun: null, planDigest: null, snapshotDigest: null,
        inventoryDigest: "inventory", contextDigest: "context", nonceHash: "nonce" }, now);
      return run;
    }
    const run = start("first");
    store.recordOutcomeFacts(run, { headRevision: SHA, handoff: "Already on main." });
    const status = verdict === "partial" ? "failed" : verdict === "unavailable" ? "not-run" : verdict;
    const exitCode = verdict === "failed" ? 1 : 0;
    const { result, facts } = effectiveCheckFacts(status === "not-run" ? { configured: true, ran: false, attemptFailed: true }
      : { configured: true, ran: true, exitCode }, { coverage: verdict === "partial" ? "partial" : "full",
        check: { attempt: "full", report: null, inventory: null }, composed: null });
    // Relative to the 05:01:34.500 poll: recorded at :33.132, finished at :33.454, settled at :35.969.
    const recorded = new Date(firstPoll - 1368), finished = new Date(firstPoll - 1046);
    if (status !== null && verdict !== "unavailable") {
      storeEvidence(store, root, run, "check-log", "check.log", Buffer.from("Checks"), "true", recorded, { captureStatus: "ok" });
      sealVerificationReceipt(store, root, run, SHA, store.liveVerifyCommand(repo)!, result, recorded, undefined, facts!);
    }
    if (status !== null) store.recordRunCheck(run, { status, exitCode: result.configured && result.ran ? result.exitCode : null, suites: [] }, recorded);
    const proof = adjudicate({ directAssessment: true, proofArtifactPresent: false, proofParse: null, handoffPresent: true,
      terminalDiffPresent: true, terminalDiffCaptureStatus: "ok", diffStat: { captured: true, truncated: false, paths: new Set() },
      verifyCommand: verdict === null ? { configured: false } : result, screenshots: [], approvedCriteria: [{ id: "check", statement: "Full check passes", evidence: ["check"] }] });
    store.saveProofVerdict(run, proof.verdict, proof.reasons, recorded, proof.matrix, proof.machineVerdict);
    // task show reads the assignment before dispatch. The finish can land between those reads.
    const read = () => ({ task: store.getTask(taskId), runs: store.runsFor(taskRef),
      assignment: assignmentBrief(assignmentOf(store, taskId, adapters.now(), { principal: "operator", repos: null, includeUnplaced: true }, root)) });
    const earlier = split ? read() : null;
    store.transact(() => {
      store.setTaskState(taskId, "done", finished);
      store.finishRun(run, { outcome: "no-change", now: finished });
    });
    const show = (snapshot = read()) => gateStateOf({ ok: true, scope: { digest: DIGEST, candidate: SHA }, ...snapshot,
      dispatch: diagnoseTaskDispatch(store, taskId, adapters.now()) });
    const stored = storeReleaseAdapter(() => store, () => {}, () => adapters.now());
    Object.assign(adapters.release!, { settling: (task: string, digest: string, shown: number | null) => stored.settling!(task, digest, shown) });
    s.onSleep.push(state => {
      if (state.step === "approval" || state.step === "check") {
        state.gate = { ...show(state.step === "approval" && earlier ? earlier : read()), approval: state.gate.approval };
      }
    });
    return { s, adapters, store, run, taskId, show, root, start };
  }

  test.each([false, true])("waits for a passed no-change release check to settle (finish between reads: %s)", async split => {
    const { s, adapters, store, run, show, root } = attempt("passed", split);
    try {
      const before = show();
      expect(before).toMatchObject({ result: { run, check: "passed", level: "full", coverage: "full" },
        dispatch: { code: "needs-verification", detail: expect.stringContaining("Required saved material is missing") } });
      expect(store.runCheckFor(run)?.status).toBe("passed");
      expect(checkAttemptOf(store, run)?.settledAt).toBeNull();
      s.onSleep.unshift(state => {
        if (state.step === "check") settleReleaseChecks(store, root, new Date(firstPoll + 1469));
      });
      const outcome = await runRelease(options(stateDir()), adapters);
      expect(outcome).toMatchObject({ ok: true, journal: { check: { run, receipt: before.result!.receipt } } });
      expect(checkAttemptOf(store, run)?.settledAt).toBe(new Date(firstPoll + 1469).toISOString());
      expect(store.proofVerdictFor(run)).toMatchObject({ verdict: "short", machineVerdict: "verified" });
      expect(show()).toEqual(before);
      expect(s.said.filter(line => line.includes("finish saving"))).toHaveLength(1);
    } finally { store.close(); }
  });

  test("an unsettled pass stops with the original dispatch diagnosis two minutes from first sight", async () => {
    const { s, adapters, store, taskId, show } = attempt();
    try {
      // Time spent reading the gate must not push the next poll beyond the deadline.
      s.onSleep.push(state => { if (state.step === "check" && state.now === firstPoll + 15_000) state.now += 500; });
      const outcome = await runRelease(options(stateDir()), adapters);
      expect(outcome).toMatchObject({ ok: false, step: "check", reason: "dispatch-blocked",
        message: expect.stringContaining(show().dispatch!.detail + " Check it with `toolroll task show " + taskId + "`") });
      expect(s.now - firstPoll).toBe(120_000);
      expect(s.said.filter(line => line.includes("finish saving"))).toHaveLength(1);
      expect(s.calls).toEqual(["fileGate"]);
    } finally { store.close(); }
  });

  test.each(["failed", "partial", "not-run", "unavailable"] as const)("a recorded %s Full check stops immediately", async verdict => {
    const { s, adapters, store, run, taskId } = attempt(verdict);
    try {
      adapters.release!.recheck = async () => ({ action: "stop", class: "deterministic", why: "unit test failed" });
      const outcome = await runRelease(options(stateDir()), adapters);
      expect(outcome).toMatchObject({ ok: false, reason: "check-failed", message: expect.stringContaining(verdict === "not-run" || verdict === "unavailable" ? verdict : "unit test failed") });
      expect(checkAttemptOf(store, run)?.settledAt).toBeNull();
      expect(await adapters.release!.settling!(taskId, DIGEST, null)).toBe(false);
      expect(s.now).toBe(firstPoll);
      expect(s.calls).toEqual(["fileGate"]);
    } finally { store.close(); }
  });

  test("only an unsettled check of this scope at least as new as the shown result can wait", async () => {
    const { s, adapters, store, run, taskId, root } = attempt(null);
    try {
      const settling = (task: string, digest: string, shown: number | null) => adapters.release!.settling!(task, digest, shown);
      expect(await settling(taskId, DIGEST, run - 1)).toBe(true);
      expect(await settling(taskId, DIGEST, run)).toBe(true);
      expect(await settling(taskId, DIGEST, run + 1)).toBe(false);
      expect(await settling(taskId, DIGEST2, null)).toBe(false);
      expect(await settling("other", DIGEST, null)).toBe(false);
      s.onSleep.unshift(state => { if (state.step === "check") settleReleaseChecks(store, root, adapters.now()); });
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason: "check-failed" });
      expect(await settling(taskId, DIGEST, null)).toBe(false);
      expect(s.calls).toEqual(["fileGate"]);
    } finally { store.close(); }
  });

  test("an older unsettled pass cannot hide a newer failed check", async () => {
    const { s, adapters, store, taskId, run, start } = attempt();
    try {
      const newer = start("retry");
      store.recordOutcomeFacts(newer, { headRevision: SHA, handoff: "Retry" });
      store.recordRunCheck(newer, { status: "failed", exitCode: 1, suites: [] }, new Date(firstPoll));
      store.saveProofVerdict(newer, "short", [], new Date(firstPoll));
      store.finishRun(newer, { outcome: "built", now: new Date(firstPoll) });
      expect(await adapters.release!.settling!(taskId, DIGEST, run)).toBe(false);
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, reason: "check-failed" });
      expect(s.now).toBe(firstPoll);
      expect(s.calls).toEqual(["fileGate"]);
    } finally { store.close(); }
  });

  test.each(["cancelled", "failed"] as const)("a %s task stops immediately even with an unsettled pass", async state => {
    const { s, adapters, store, taskId, start } = attempt("passed", true);
    try {
      if (state === "failed") store.finishRun(start("retry"), { outcome: "failed", now: new Date(firstPoll) });
      store.setTaskState(taskId, state, new Date(firstPoll));
      expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: false, step: "check", reason: "dispatch-blocked" });
      expect(s.now).toBe(firstPoll);
      expect(s.calls).toEqual(["fileGate"]);
    } finally { store.close(); }
  });

  test("stops early with dispatch-blocked, actionable fix command, and waiting mark when check cannot start", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const marks: { step: string; state: string; detail: string | null }[] = [];
    adapters.progress = input => { marks.push({ step: input.step, state: input.state, detail: input.detail ?? null }); };
    s.onSleep = [state => {
      if (state.gate.exists && state.gate.approval === null) {
        state.gate.approval = { by: "alex", at: new Date(state.now).toISOString(), digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
        state.gate.dispatch = {
          code: "agent-not-checked",
          summary: "Antigravity isn't checked",
          detail: "Antigravity isn't checked on mac — run `toolroll agents check antigravity` there.",
          since: new Date(state.now).toISOString(),
        };
      }
    }];
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "check", reason: "dispatch-blocked" });
    if (!outcome.ok) {
      expect(outcome.message).toContain("toolroll agents check antigravity");
      expect(outcome.message).toContain("Once fixed, rerun");
    }
    expect(s.now - T0).toBeLessThan(60_000);
    // Preserves the check waiting mark rather than clobbering it with generic failed.
    const checkMarks = marks.filter(m => m.step === "check");
    expect(checkMarks.at(-1)).toMatchObject({ step: "check", state: "waiting", detail: expect.stringContaining("toolroll agents check antigravity") });
    expect(checkMarks.some(m => m.state === "failed")).toBe(false);
  });

  test("unlisted dispatch skip code fails safe and stops early with task show fallback command", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    s.onSleep = [state => {
      if (state.gate.exists && state.gate.approval === null) {
        state.gate.approval = { by: "alex", at: new Date(state.now).toISOString(), digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
        state.gate.dispatch = { code: "custom-refusal", summary: "Builder refused", detail: "Missing credential.", since: new Date(state.now).toISOString() };
      }
    }];
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "check", reason: "dispatch-blocked" });
    if (!outcome.ok) {
      expect(outcome.message).toContain(`toolroll task show ${s.gateId}`);
      expect(outcome.message).toContain("Builder refused: Missing credential");
    }
  });

  test("self-clearing dispatch codes (worker-at-capacity, provider-quota) keep polling, print elapsed progress, and lift waiting once running", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    const marks: { step: string; state: string; detail: string | null }[] = [];
    adapters.progress = input => { marks.push({ step: input.step, state: input.state, detail: input.detail ?? null }); };
    let sleeps = 0;
    s.onSleep = [state => {
      if (state.gate.exists && state.gate.approval === null) {
        state.gate.approval = { by: "alex", at: new Date(state.now).toISOString(), digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
        state.gate.dispatch = { code: "provider-quota", summary: "sonnet is out of 5-hour quota until it resets; add a fallback", detail: "It starts again by itself when the quota resets.", since: new Date(state.now).toISOString() };
        return;
      }
      sleeps++;
      // Advance past one PROGRESS_MS interval while still waiting on quota, then move to running, then pass.
      if (sleeps === 1) {
        state.now += PROGRESS_MS;
      } else if (sleeps === 2) {
        state.gate.dispatch = { code: "running", summary: "Running now", detail: "A builder is working on it now.", since: new Date(state.now).toISOString() };
      } else if (sleeps === 3) {
        state.gate.result = { run: 2757, head: state.gate.candidate, check: "passed", level: "full", receipt: RECEIPT, worktree: "/worktrees/release" };
      }
    }];
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: true });
    expect(s.said.some(line => line.includes("still waiting for the release check"))).toBe(true);
    expect(s.said.filter(line => line.includes("out of 5-hour quota"))).toHaveLength(1);
    expect(s.said.filter(line => line.includes("Running now"))).toHaveLength(1);
    expect(marks.filter(m => m.step === "check").map(m => m.state)).toContain("running");
  });

  test("a running result is never stopped even if dispatch reports a blocking code", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    let ticks = 0;
    s.onSleep = [state => {
      if (state.gate.exists && state.gate.approval === null) {
        state.gate.approval = { by: "alex", at: new Date(state.now).toISOString(), digest: DIGEST, basis: "password", role: "approver", active: true, person: { ok: true, method: "password-now" } };
        state.gate.result = { run: 2757, head: state.gate.candidate, check: "running", level: "full", receipt: RECEIPT, worktree: "/worktrees/release" };
        state.gate.dispatch = { code: "signed-out", summary: "Signed out", detail: "Run `claude auth login`.", since: new Date(state.now).toISOString() };
        return;
      }
      if (++ticks >= 2) {
        state.gate.result = { run: 2757, head: state.gate.candidate, check: "passed", level: "full", receipt: RECEIPT, worktree: "/worktrees/release" };
      }
    }];
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: true });
  });
});
