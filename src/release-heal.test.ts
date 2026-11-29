/**
 * A release runs itself to the end (docs/plans/self-healing.md items 10–17): the stops of 0.9.130 — Toolroll's own git
 * lock during the check, GitHub's 504 at a step boundary, a CI runner failing before the tests — end with the release
 * done and no person act beyond the one approval; and the stops that must stay a person's never run again by
 * themselves: a revoked approval, a changed scope or head, a merge or tag whose answer was lost, a publication hold, a
 * crash between the steps of `--new`, a budget that a restart doesn't reset.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CheckoutBusy } from "./git-views.js";
import { journalFile, readJournal, REQUIRED_PR_CHECKS, runRelease, writeJournal, type CheckRun, type ReleaseAdapters, type ReleaseOutcome } from "./release.js";
import { NotYetPublished } from "./release-stops.js";
import { HEAL_MAX, superviseRelease } from "./release-supervise.js";
import { MERGE, NEXT, options, passing, releaseWorld, SHA, stateDir, world, type World } from "../test/release-world.js";

const BRANCH = "toolroll/simplify-release";
const GATEWAY = "gh api git/ref: HTTP 504: 504 Gateway Timeout (https://api.github.com/graphql)";

/** `toolroll release` as the CLI runs it: one run (with `extra`, --new included), then the supervisor, which runs it
 * again from its journal as the stops allow, never with --new. */
async function released(dir: string, adapters: ReleaseAdapters, extra: Partial<Parameters<typeof runRelease>[0]> = {}): Promise<{ outcome: ReleaseOutcome; runs: number }> {
  const base = { ...options(dir), leaseOwner: "this-command" };
  let runs = 1;
  const first = await runRelease({ ...base, ...extra }, adapters);
  const outcome = await superviseRelease(first, { again: () => { runs++; return runRelease(base, adapters); }, now: () => adapters.now(), sleep: adapters.sleep, say: adapters.say, read: readJournal, write: writeJournal });
  return { outcome, runs };
}

/** Throw `error` from `call` the first `times` times it is asked while the release is at `step`. */
function failing<A extends unknown[], R>(s: World, step: string, times: number, error: () => Error, call: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  let left = times;
  return async (...args: A) => {
    if (s.step === step && left > 0) { left--; throw error(); }
    return call(...args);
  };
}

const said = (s: World) => s.said.join("\n");
const once = (s: World, call: string) => s.calls.filter(one => one === call).length;

describe("the stops of 0.9.130 finish by themselves", () => {
  test("Toolroll's own git holding the checkout during the check is waited for, never a config refusal", async () => {
    const { s, adapters } = releaseWorld();
    adapters.repo.remoteHead = failing(s, "check", 3, () => new CheckoutBusy(), adapters.repo.remoteHead);
    const outcome = await runRelease(options(stateDir()), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done" } });
    expect(said(s)).toContain("waiting for Toolroll's own git on this checkout");
    expect(said(s)).not.toMatch(/Git config|rerun/);
  });

  test("the lock outlasting a step boundary stops as checkout-busy, and the release goes on by itself from its journal", async () => {
    const { s, adapters } = world();
    adapters.repo.remoteHead = failing(s, "merge", 1, () => new CheckoutBusy(), adapters.repo.remoteHead);
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done", heal: { counts: { "checkout-busy": 1 }, total: 1 } } });
    expect(runs).toBe(2);
    expect(once(s, "merge")).toBe(1);
    expect(once(s, "deploy")).toBe(1);
  });

  test("GitHub's 504 at a step boundary is run again by itself, with nothing done twice", async () => {
    const { s, adapters } = world();
    adapters.github.mainHead = failing(s, "gate", 2, () => new Error(GATEWAY), adapters.github.mainHead);
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done", heal: { counts: { network: 2 } } } });
    expect(runs).toBe(3);
    expect(s.calls).toEqual(["fileGate", "complete", "deploy", "switchLinks", "merge", "deleteBranch", "createTag", "propose", "brewMerge"]);
    expect(said(s)).toContain("Toolroll goes on by itself from gate");
  });

  test("a required check whose runner failed before the tests is run again once, whole, and the release goes on", async () => {
    const { s, adapters } = world();
    s.gateSeesChecks = true;
    const runner = (run: CheckRun): CheckRun => run.name === "node 24 · ubuntu-latest" ? { ...run, conclusion: "failure", beforeTests: true, workflowRun: 77 } : run;
    s.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map(runner));
    const reruns: number[] = [];
    adapters.github.rerun = async (_repo, id) => { reruns.push(id); s.checks.set(SHA, passing(REQUIRED_PR_CHECKS)); return { ok: true }; };
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done", ciRerun: { sha: SHA, runs: [77] } } });
    expect(reruns).toEqual([77]);
    expect(runs).toBe(1);
  });
});

describe("red CI waits, and is rerun at most once", () => {
  const red = (beforeTests: boolean) => {
    const w = world();
    w.s.gateSeesChecks = true;
    w.s.checks.set(SHA, passing(REQUIRED_PR_CHECKS).map(run => run.name === "git 2.41 · debian trixie" ? { ...run, conclusion: "failure", beforeTests, workflowRun: 91 } : run));
    const reruns: number[] = [];
    w.adapters.github.rerun = async (_repo, id) => { reruns.push(id); return { ok: true }; };
    return { ...w, reruns };
  };

  test("a test failure is never rerun: it waits for a person within the gate's limit, then stops for one, nothing filed", async () => {
    const { s, adapters, reruns } = red(false);
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "gate", reason: "ci-failed", message: expect.stringContaining("Rerun the failed job on GitHub or push a fix") });
    expect(reruns).toEqual([]);
    expect(runs).toBe(1);
    expect(s.calls).toEqual([]);
  });

  test("a runner failure beside a test failure in the same workflow is never rerun: a rerun would run the test again too", async () => {
    const { s, adapters, reruns } = red(true);
    // A job the release doesn't require, in the same workflow run, failed in its tests.
    s.checks.set(SHA, [...s.checks.get(SHA)!, { name: "node 24 · shard 3/8", status: "completed", conclusion: "failure", beforeTests: false, workflowRun: 91 }]);
    const { outcome } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "gate", reason: "ci-failed" });
    expect(reruns).toEqual([]);
    // Nor when that job's record can't be read.
    const unread = red(true);
    unread.s.checks.set(SHA, [...unread.s.checks.get(SHA)!, { name: "node 24 · shard 3/8", status: "completed", conclusion: "failure", beforeTests: null, workflowRun: 91 }]);
    expect((await released(stateDir(), unread.adapters)).outcome).toMatchObject({ ok: false, reason: "ci-failed" });
    expect(unread.reruns).toEqual([]);
  });

  test("a runner failure that comes back after its one rerun is never rerun again", async () => {
    const { adapters, reruns } = red(true);
    const { outcome } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "gate", reason: "ci-failed" });
    expect(reruns).toEqual([91]);
  });

  test("red right before the deploy waits within the ci limit, then stops for a person: nothing deploys on red", async () => {
    const { s, adapters } = red(false);
    // The approval came while CI was red: the deploy still waits for every required check on the exact commit.
    s.gateSeesChecks = false;
    const outcome = await runRelease({ ...options(stateDir()), limits: { ci: 30 } }, { ...adapters, github: { ...adapters.github,
      checks: async (repo, sha) => s.step === "deploy" ? passing(REQUIRED_PR_CHECKS).map((run, i) => ({ id: i + 1, app: "github-actions", suite: 1, head: sha, ...run, ...(run.name === "git 2.41 · debian trixie" ? { conclusion: "failure", beforeTests: false } : {}) })) : adapters.github.checks(repo, sha) } });
    expect(outcome).toMatchObject({ ok: false, step: "deploy", reason: "ci-failed" });
    expect(once(s, "deploy")).toBe(0);
  });
});

describe("what stays a person's never runs again by itself", () => {
  /** A release stopped at `step` by Toolroll's own git lock (a resumable stop), with `meanwhile` applied before the
   * supervisor's run again. */
  async function interrupted(step: string, meanwhile: (w: ReturnType<typeof releaseWorld>) => void) {
    const w = releaseWorld();
    w.adapters.repo.remoteHead = failing(w.s, step, 1, () => new CheckoutBusy(), w.adapters.repo.remoteHead);
    let applied = false;
    w.s.onSleep.push(state => { if (!applied && state.said.some(line => line.includes("Toolroll goes on by itself"))) { applied = true; meanwhile(w); } });
    return { ...w, ...(await released(stateDir(), w.adapters)) };
  }

  test("an approval revoked meanwhile stops the run again before anything changes", async () => {
    const { s, outcome, runs } = await interrupted("complete", w => { w.rel.state = "revoked"; });
    expect(outcome).toMatchObject({ ok: false, reason: "release" });
    expect(runs).toBe(2);
    expect(once(s, "deploy")).toBe(0);
  });

  test("a scope changed meanwhile stops it", async () => {
    const { s, outcome } = await interrupted("complete", w => { w.s.gate.scopeDigest = "scope-digest-other"; });
    expect(outcome).toMatchObject({ ok: false, reason: "scope-changed" });
    expect(once(s, "deploy")).toBe(0);
  });

  test("a head moved after the deploy stops it before the merge", async () => {
    const { s, outcome } = await interrupted("merge", w => { w.s.branchHead = NEXT; w.s.pr = { ...w.s.pr, head: NEXT }; });
    expect(outcome).toMatchObject({ ok: false, step: "merge", reason: "drift" });
    expect(once(s, "merge")).toBe(0);
  });

  test("a merge whose answer was lost is never asked again: GitHub's record decides", async () => {
    const { s, adapters } = world();
    let asked = 0;
    adapters.github.merge = async () => { asked++; throw new Error("gh api pulls merge: HTTP 502 Bad Gateway"); };
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "merge", reason: "write-unknown" });
    expect(asked).toBe(1);
    expect(runs).toBe(1);
    expect(once(s, "createTag")).toBe(0);
  });

  test("a merge that landed though its answer was lost is the merge, read from GitHub", async () => {
    const { s, adapters } = world();
    const merge = adapters.github.merge;
    adapters.github.merge = async (...args) => { await merge(...args); throw new Error("gh api pulls merge: HTTP 502 Bad Gateway"); };
    const { outcome } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done", merge: { sha: MERGE } } });
    expect(once(s, "merge")).toBe(1);
  });

  test("a tag whose answer was lost is never pushed again", async () => {
    const { s, adapters } = world();
    let asked = 0;
    adapters.github.createTag = async () => { asked++; throw new Error("creating v0.9.52: HTTP 503 Service Unavailable"); };
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "tag", reason: "write-unknown" });
    expect([asked, runs]).toEqual([1, 1]);
    expect(s.tags.size).toBe(0);
  });

  test("a tag whose answer was lost stays unknown while a publication hold arrives meanwhile, and the hold then stops it", async () => {
    const { s, adapters } = releaseWorld();
    let held: string | null = null, asked = 0;
    adapters.release!.auto = { setting: async () => false, publishHeld: async () => held } as never;
    adapters.github.createTag = async () => { asked++; throw new Error("creating v0.9.52: HTTP 502 Bad Gateway"); };
    // While GitHub's record is read back, a person's hold lands.
    s.onSleep.push(state => { if (state.step === "tag") held = "Pull request checks stopped passing after the merge"; });
    const dir = stateDir();
    expect((await released(dir, adapters)).outcome).toMatchObject({ ok: false, step: "tag", reason: "write-unknown" });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, step: "tag", reason: "approval", message: expect.stringContaining("until a person lets it go on") });
    expect(asked).toBe(1);
    expect(s.tags.size).toBe(0);
  });

  test("a publication held for a person stays held", async () => {
    const { s, adapters } = releaseWorld();
    adapters.release!.auto = { setting: async () => false, publishHeld: async () => "Pull request checks stopped passing after the merge" } as never;
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: false, step: "tag", reason: "approval", message: expect.stringContaining("until a person lets it go on") });
    expect(runs).toBe(1);
    expect(s.tags.size).toBe(0);
  });

  test("a restart doesn't reset the budget: it continues the journal's count to its limit", async () => {
    const dir = stateDir();
    const { s, adapters } = world();
    adapters.github.mainHead = async () => { if (s.step === "gate" || s.step === "") throw new Error(GATEWAY); return s.main; };
    // The first command is killed during its fourth run again (after it was counted).
    let again = 0;
    const base = { ...options(dir), leaseOwner: "first" };
    const killed = superviseRelease(await runRelease(base, adapters), { again: async () => { if (++again === 4) throw new Error("killed"); return runRelease(base, adapters); },
      now: () => adapters.now(), sleep: adapters.sleep, say: adapters.say, read: readJournal, write: writeJournal });
    await expect(killed).rejects.toThrow("killed");
    expect(readJournal(journalFile(dir, BRANCH))?.heal).toMatchObject({ counts: { network: 4 }, total: 4 });
    // A person runs it again: one run of theirs, then only what the journal's budget has left.
    const { outcome, runs } = await released(dir, adapters);
    expect(outcome).toMatchObject({ ok: false, reason: "network" });
    expect(runs).toBe(1 + HEAL_MAX["network"]! - 4);
    expect(readJournal(journalFile(dir, BRANCH))?.heal).toMatchObject({ counts: { network: HEAL_MAX["network"] } });
    expect(said(s)).toContain("Toolroll stopped running it again by itself");
  });
});

describe("--new sets the earlier release aside, resumably", () => {
  test("a crash between its steps is finished by the next run, with nothing filed, deployed, merged or tagged twice", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    const { s, adapters } = w;
    // The first release's check fails on this commit.
    s.onSleep.unshift(state => { if (state.gateId === "release-0.9.52-aaaaaaa" && state.gate.approval !== null && state.gate.result === null) state.gate.result = { run: 2700, head: SHA, check: "failed", level: "full", receipt: "r-failed", worktree: "/w" }; });
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "check-failed" });
    const asked: string[] = [];
    let call = 0;
    adapters.release!.supersede = async input => {
      asked.push(input.taskId);
      call++;
      if (call === 1) return { state: "stopping", steps: ["held", "stop-requested"], why: "build #2700 is stopping" };
      if (call === 2) throw new Error("the coordinator was killed");
      // The plane revoked the earlier release; a person's yes to the new task opens a release of its own.
      Object.assign(w.rel, { state: "open", tipTask: "", id: 2 }); w.rel.tasks.clear();
      return { state: "done", steps: ["cancelled", "approval-withdrawn", "authority-revoked", "archived"] };
    };
    expect(await runRelease({ ...options(dir), fresh: true }, adapters)).toMatchObject({ ok: false, reason: "error" });
    expect(readJournal(journalFile(dir, BRANCH))?.superseding).toMatchObject({ task: "release-0.9.52-aaaaaaa", steps: ["held", "stop-requested"], done: null });
    // The next run, without --new, finishes setting it aside first, then starts over as the person asked.
    const { outcome } = await released(dir, adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done", task: { id: "release-0.9.52-aaaaaaa-2" } } });
    expect(asked).toEqual(["release-0.9.52-aaaaaaa", "release-0.9.52-aaaaaaa", "release-0.9.52-aaaaaaa"]);
    const aside = readdirSync(join(dir, "releases")).filter(name => name.includes(".superseded-"));
    expect(aside).toHaveLength(1);
    expect(readJournal(join(dir, "releases", aside[0]!))?.superseding).toMatchObject({ steps: ["held", "stop-requested", "cancelled", "approval-withdrawn", "authority-revoked", "archived"], done: expect.any(String) });
    expect([once(s, "fileGate"), once(s, "deploy"), once(s, "merge"), once(s, "createTag")]).toEqual([2, 1, 1, 1]);
  });

  test("another checkout's (or repository's) release of the same branch is never recovered or set aside", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    w.s.onSleep.unshift(state => { if (state.gate.approval !== null && state.gate.result === null) state.gate.result = { run: 2700, head: SHA, check: "failed", level: "full", receipt: "r-failed", worktree: "/w" }; });
    expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: false, reason: "check-failed" });
    const asked: string[] = [];
    w.adapters.release!.supersede = async input => { asked.push(input.taskId); return { state: "done", steps: [] }; };
    // Project B, same state folder and branch name: its --new never touches project A's journaled task.
    expect(await runRelease({ ...options(dir), checkout: "/other-project", fresh: true }, w.adapters)).toMatchObject({ ok: false, reason: "checkout" });
    const github = w.adapters.repo.github;
    w.adapters.repo.github = async () => "someone/else";
    expect(await runRelease({ ...options(dir), fresh: true }, w.adapters)).toMatchObject({ ok: false, reason: "drift" });
    w.adapters.repo.github = github;
    expect(asked).toEqual([]);
    // Project A's journal is exactly as A left it: not even B's stop is written into it.
    expect(readJournal(journalFile(dir, BRANCH))).toMatchObject({ task: { id: "release-0.9.52-aaaaaaa" }, stopped: { reason: "check-failed" } });
    expect(readJournal(journalFile(dir, BRANCH))?.superseding ?? null).toBeNull();
  });

  test("refused once the earlier release began merging: nothing new starts", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    w.s.onSleep.unshift(state => { if (state.gate.approval !== null && state.gate.result === null) state.gate.result = { run: 2700, head: SHA, check: "failed", level: "full", receipt: "r-failed", worktree: "/w" }; });
    expect(await runRelease(options(dir), w.adapters)).toMatchObject({ ok: false, reason: "check-failed" });
    w.adapters.release!.supersede = async () => ({ state: "refused", why: "release 1 already began merging", merging: true });
    expect(await runRelease({ ...options(dir), fresh: true }, w.adapters)).toMatchObject({ ok: false, reason: "merging" });
    // The intent is dropped, so the earlier release can still be finished as it is.
    expect(readJournal(journalFile(dir, BRANCH))).toMatchObject({ task: { id: "release-0.9.52-aaaaaaa" }, superseding: null });
    expect(once(w.s, "fileGate")).toBe(1);
  });
});

describe("the rest of the road", () => {
  test("an earlier operation's process still running is waited for until the plane proves it gone", async () => {
    const dir = stateDir();
    const w = releaseWorld();
    const { s, adapters, rel } = w;
    expect(await runRelease({ ...options(dir), limits: { quiet: 1 } }, { ...adapters, toolroll: { ...adapters.toolroll, busy: async () => ({ running: 1, tasks: ["other"] }) } })).toMatchObject({ ok: false, step: "quiet" });
    rel.ops.set("deploy-9", { id: "deploy-9", kind: "deploy", state: "running", candidate: SHA, externalRef: null, reservedAt: new Date(s.now).toISOString(), issuerGone: false });
    let polls = 0;
    s.onSleep.push(() => { if (++polls === 3) rel.ops.get("deploy-9")!.issuerGone = true; });
    const outcome = await runRelease(options(dir), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done" } });
    expect(said(s)).toContain("the process that started the earlier deploy (operation deploy-9) to end");
  });

  test("one this very process started (its answer lost here) is never waited for", async () => {
    const dir = stateDir();
    const { s, adapters, rel } = releaseWorld();
    expect(await runRelease({ ...options(dir), limits: { quiet: 1 } }, { ...adapters, toolroll: { ...adapters.toolroll, busy: async () => ({ running: 1, tasks: ["other"] }) } })).toMatchObject({ ok: false, step: "quiet" });
    rel.ops.set("merge-9", { id: "merge-9", kind: "merge", state: "unknown", candidate: SHA, externalRef: null, reservedAt: new Date(s.now).toISOString(), issuerGone: false });
    const operations = adapters.release!.operations;
    adapters.release!.operations = async id => (await operations(id)).map(op => op.id === "merge-9" ? { ...op, issuedHere: true } : op);
    const before = s.now;
    expect(await runRelease(options(dir), adapters)).toMatchObject({ ok: false, reason: "operation-in-flight", message: expect.stringContaining("started by this process") });
    expect(s.now).toBe(before);
  });

  test("a relink that fails is tried again, bounded, and only while the services still run the new build", async () => {
    const { s, adapters } = world();
    const switchLinks = adapters.toolroll.switchLinks;
    let tries = 0;
    adapters.toolroll.switchLinks = async (...args) => { if (++tries === 1) { s.linkFails = true; } else s.linkFails = false; return switchLinks(...args); };
    expect(await runRelease(options(stateDir()), adapters)).toMatchObject({ ok: true, journal: { step: "done" } });
    expect(tries).toBe(2);

    const stuck = world();
    stuck.s.linkFails = true;
    expect(await runRelease(options(stateDir()), stuck.adapters)).toMatchObject({ ok: false, step: "link", reason: "link", message: expect.stringContaining("after 3 tries") });
    expect(once(stuck.s, "switchLinks")).toBe(3);
    expect([...stuck.s.links.values()].every(link => !link?.includes("browser-new"))).toBe(true);
  });

  test("npm's tarball not served yet leaves Homebrew pending, finished by itself once it is", async () => {
    const { s, adapters } = world();
    const propose = adapters.homebrew.propose;
    let asked = 0;
    adapters.homebrew.propose = async version => { if (++asked === 1) throw new NotYetPublished("npm doesn't serve the tarball yet"); return propose(version); };
    const { outcome, runs } = await released(stateDir(), adapters);
    expect(outcome).toMatchObject({ ok: true, journal: { step: "done", homebrew: { state: "current", merged: true } } });
    expect(runs).toBe(2);
    expect(once(s, "createTag")).toBe(1);
  });

  test("a deployment that refused because work started is waited out when the plane proves nothing changed, never otherwise", async () => {
    const busy = (idle: boolean) => {
      const w = world();
      const deploy = w.adapters.toolroll.deploy;
      let asked = 0;
      w.adapters.toolroll.deploy = async input => ++asked === 1 ? { ok: false, message: "Current work must finish first: 1 chat or helper conversation still answering. The deployment checks once and doesn't wait." } : deploy(input);
      w.adapters.toolroll.deploymentIdle = async () => idle;
      return w;
    };
    const waited = busy(true);
    expect((await released(stateDir(), waited.adapters)).outcome).toMatchObject({ ok: true, journal: { step: "done", heal: { counts: { "deploy-busy": 1 } } } });
    const unproved = busy(false);
    expect((await released(stateDir(), unproved.adapters)).outcome).toMatchObject({ ok: false, step: "deploy", reason: "deploy" });
  });
});
