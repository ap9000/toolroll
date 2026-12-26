import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { git, write } from "./harness.js";
import { assignmentOf } from "../../src/assignment.js";
import { mergeChecklistOf } from "../../src/merge-checklist.js";
import { land, landedStanding, landingHistoryOf, landingOf, landingWords, LAND_INTENT, LAND_SETTLED, readLanding, recognisedOnBranch } from "../../src/local-landing.js";
import { readGit } from "../../src/task-base.js";
import { recordActionWhole } from "../../src/action-ledger.js";
import { run as execRun } from "../../src/exec.js";
import type { Runner } from "../../src/backend.js";
import { savePublishing } from "../../src/pull-request-flow.js";
import { NOW, scratch, store, repo, root, person, access, options, at, built, landNow, racing } from "./local-landing-fixture.js";

describe("undo: a new commit that reverts exactly what landed", () => {
  test("undo after later work keeps the later work", async () => {
    const { base } = built("t", { "a.txt": "two\n" });
    await landNow("t");
    git(repo, "worktree", "add", "-q", join(scratch(), "later"), "main");
    write(join(scratch(), "later", "c.txt"), "later\n");
    git(join(scratch(), "later"), "add", "-A");
    git(join(scratch(), "later"), "commit", "-qm", "later");
    git(repo, "worktree", "remove", join(scratch(), "later"));
    const later = at();
    const { landed } = await landNow("t", { undo: true });
    expect(landed).toMatchObject({ ok: true, kind: "undo", mode: "ref" });
    expect(git(repo, "rev-parse", "main^")).toBe(later);
    expect(git(repo, "show", "main:a.txt")).toBe("one");
    expect(git(repo, "show", "main:c.txt")).toBe("later");
    expect(git(repo, "rev-list", "--count", `${base}..main`)).toBe("3");
    expect(landingOf(store, "t")?.undone).toBe(true);
    expect(await readLanding(store, "t", access(), NOW, { ...options(), undo: true })).toMatchObject({ ok: false, reason: "nothing" });
  });

  test("undo while main is checked out in the folder refuses with the git revert command; main unchanged", async () => {
    built("t", { "a.txt": "two\n" });
    await landNow("t");
    git(repo, "checkout", "-q", "main");
    const landedAt = at();
    const read = await readLanding(store, "t", access(), NOW, { ...options(), undo: true });
    expect(read).toMatchObject({ ok: false, reason: "occupied" });
    expect(!read.ok && read.message).toContain(`git -C '${repo}' revert --no-edit`);
    expect(at()).toBe(landedAt);
  });
});

describe("the landed commit is exactly what was read and checked (everyday-9 A1)", () => {
  test("its id is in the yes before anything is written, made from the completion's own time: the same inputs give the same commit", async () => {
    built("t", { "a.txt": "two\n" });
    const first = await readLanding(store, "t", access(), NOW, options());
    const second = await readLanding(store, "t", access(), new Date(NOW.getTime() + 60_000), options());
    if (!first.ok || !("plan" in first) || !second.ok || !("plan" in second)) throw new Error("plan");
    expect(second.plan.squash?.commit).toBe(first.plan.squash?.commit);
    expect(second.plan.key).toBe(first.plan.key);
    expect(() => git(repo, "cat-file", "-e", first.plan.squash!.commit)).toThrow();
    expect(landingWords(first.plan).join("\n")).toContain("Checks ran on these exact files");
    const { landed } = await landNow("t");
    expect(landed).toMatchObject({ ok: true, commit: first.plan.squash?.commit });
    expect(git(repo, "rev-parse", `refs/toolroll/land/t/${first.plan.squash!.commit}`)).toBe(first.plan.squash?.commit);
  });

  test("a different squash after the yes (another parent, or other words) is refused: nothing lands", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    store.handle.prepare("UPDATE task SET title = ? WHERE id = 't'").run("Different words");
    const before = at();
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false, reason: "stale" });
    expect(at()).toBe(before);
  });

  test("the commit written isn't the one read (a git that answers another id): refused before anything moves", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    const lying: Runner = async (file, args, opts) => {
      const ran = await execRun(file, args, opts);
      return args.includes("hash-object") ? { ...ran, stdout: `${"e".repeat(40)}\n` } : ran;
    };
    const before = at();
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options({ git: lying }))).toMatchObject({ ok: false, reason: "stale" });
    expect(at()).toBe(before);
  });
});

describe("already on main (everyday-9 A3): recognised for display, never granting anything", () => {
  test("merged by hand: the page says On main, Land offers nothing; Toolroll records no landing", async () => {
    const { head } = built("t", { "a.txt": "two\n" });
    git(repo, "update-ref", "refs/heads/main", head);
    expect(recognisedOnBranch(store, repo, "t", head, readGit)).toBeNull(); // nothing recorded and the folder is on work
    git(repo, "checkout", "-q", "main");
    expect(recognisedOnBranch(store, repo, "t", head, readGit)).toEqual({ words: `Landed on main (${head.slice(0, 7)})`, reverted: false });
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: false, reason: "nothing" });
    expect(landingOf(store, "t")).toBeNull();
  });

  test("a handed-off landing commit brought in by the person: recognised once main contains it", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "notes.txt"), "mine\n");
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
    const head = assignmentOf(store, "t", NOW, { principal: "operator", repos: [repo] }, root)!.receipt!.head;
    expect(recognisedOnBranch(store, repo, "t", head, readGit)).toBeNull();
    git(repo, "merge", "-q", "--ff-only", landed.commit);
    expect(recognisedOnBranch(store, repo, "t", head, readGit)).toEqual({ words: `Landed on main (${landed.commit.slice(0, 7)})`, reverted: false });
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: false, reason: "nothing" });
  });

  test("the person's own revert (everyday-9 #3): said only when a later commit is exactly the inverse; ancestry alone claims nothing", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
    const head = assignmentOf(store, "t", NOW, { principal: "operator", repos: [repo] }, root)!.receipt!.head;
    git(repo, "merge", "-q", "--ff-only", landed.commit);
    writeFileSync(join(repo, "other.txt"), "later work\n");
    git(repo, "add", "other.txt");
    git(repo, "commit", "-qm", "later work");
    expect(recognisedOnBranch(store, repo, "t", head, readGit)?.reverted).toBe(false);
    // A commit that undoes it and changes something else too is not its revert.
    writeFileSync(join(repo, "a.txt"), "one\n");
    writeFileSync(join(repo, "other.txt"), "changed\n");
    git(repo, "commit", "-qam", "undo and more");
    expect(recognisedOnBranch(store, repo, "t", head, readGit)?.reverted).toBe(false);
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    // The exact inverse, after other work: said, as history.
    git(repo, "revert", "--no-edit", landed.commit);
    expect(recognisedOnBranch(store, repo, "t", head, readGit)).toEqual({ words: `Landed on main (${landed.commit.slice(0, 7)}) · a later commit reverted it`, reverted: true });
    // It grants nothing: the task stays as it was, and nothing is recorded.
    expect(landingOf(store, "t")).toBeNull();
    // The command says it as the page does (everyday-9 E1), and still refuses: a revert never makes it landable again.
    expect(await readLanding(store, "t", access(), NOW, options())).toEqual({ ok: false, reason: "nothing", message: `Landed on main (${landed.commit.slice(0, 7)}) · a later commit reverted it.` });
    expect(landingHistoryOf(store, repo, "t", head, readGit)).toMatchObject({ landed: true, reverted: true, recorded: false });
    // "Can I merge?" answers with the history, never "Not yet".
    expect(mergeChecklistOf(store, "t", NOW, { principal: "operator", repos: [repo] }, root)).toMatchObject({ answer: "landed", rows: [], sentence: `Landed on main (${landed.commit.slice(0, 7)}) · a later commit reverted it` });
  });

  test("a recorded landing stays history: Landed, never On main now; a later exact inverse is said (everyday-9 #3)", async () => {
    built("t", { "a.txt": "two\n" });
    const before = at();
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff !== null) throw new Error(JSON.stringify(landed));
    expect(landedStanding(store, "t", readGit)).toEqual({ words: `Landed on main (${landed.commit.slice(0, 7)}).`, reverted: false });
    const inverse = git(repo, "commit-tree", `${before}^{tree}`, "-p", landed.commit, "-m", "Revert it");
    git(repo, "update-ref", "refs/heads/main", inverse);
    expect(landedStanding(store, "t", readGit)).toEqual({ words: `Landed on main (${landed.commit.slice(0, 7)}) · a later commit reverted it`, reverted: true });
    expect(landingOf(store, "t")).toMatchObject({ undone: false });
    // The command reads the same history (everyday-9 E1); nothing more lands.
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: true, landed: { commit: landed.commit, reverted: true } });
  });

  test("a merged side branch that never saw the landing holds the same inverse change: not a revert (review round 1)", async () => {
    built("t", { "a.txt": "two\n" });
    const before = at();
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff !== null) throw new Error(JSON.stringify(landed));
    // A side branch from before the landing: one→two, then two→one (the exact inverse of the landing's change).
    const two = git(repo, "commit-tree", `${landed.commit}^{tree}`, "-p", before, "-m", "side: two");
    const back = git(repo, "commit-tree", `${before}^{tree}`, "-p", two, "-m", "side: back to one");
    // Merged into main, keeping the landing's files: the landing still stands.
    const merge = git(repo, "commit-tree", `${landed.commit}^{tree}`, "-p", landed.commit, "-p", back, "-m", "merge side");
    git(repo, "update-ref", "refs/heads/main", merge);
    expect(landedStanding(store, "t", readGit)).toEqual({ words: `Landed on main (${landed.commit.slice(0, 7)}).`, reverted: false });
  });

  test("recognition never grants acceptance: work not accepted stays not accepted, and Land still refuses it", async () => {
    const { head } = built("t", { "a.txt": "two\n" }, { complete: false });
    git(repo, "update-ref", "refs/heads/main", head);
    git(repo, "checkout", "-q", "main");
    const before = assignmentOf(store, "t", NOW, { principal: "operator", repos: [repo] }, root)?.state;
    expect(before).not.toBe("complete");
    // A build-writable branch containing the commit changes nothing about the task.
    recognisedOnBranch(store, repo, "t", head, readGit);
    expect(assignmentOf(store, "t", NOW, { principal: "operator", repos: [repo] }, root)?.state).toBe(before);
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: false, reason: "not-complete" });
    expect(await land(store, "t", { key: "0".repeat(16), into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false });
    expect(landingOf(store, "t")).toBeNull();
  });
});

describe("attack: land around a project's pull requests", () => {
  const publishOn = () => savePublishing(store, { repo, githubRepo: "alex/shop", remote: "origin", base: "main", account: "alex" }, "alex", {}, NOW);

  test("pull requests on: the look, a yes read before they were set up, and an undo all refuse; main unchanged", async () => {
    built("t", { "a.txt": "two\n" });
    const before = at();
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    publishOn();
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: false, reason: "pull-requests" });
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false, reason: "pull-requests" });
    expect(await land(store, "t", { key: "0".repeat(16), undo: true }, person, access(), NOW, options())).toMatchObject({ ok: false, reason: "pull-requests" });
    expect(at()).toBe(before);
  });

  test("pull requests set up while it lands: the last check refuses before anything moves", async () => {
    built("t", { "a.txt": "two\n" });
    const before = at();
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options({ git: racing("list", publishOn, 2) }))).toMatchObject({ ok: false, reason: "pull-requests" });
    expect(at()).toBe(before);
  });
});

describe("squash: exactly the reviewed change lands, as one commit (everyday-9 A1)", () => {
  /** A candidate carrying two rejected attempts' commits before its last one. */
  function stacked(id: string): { head: string; rejected: string[] } {
    const start = at();
    git(repo, "checkout", "-q", "-b", `rejected-${id}`, "main");
    const rejected: string[] = [];
    for (const [n, text] of [["1", "first try\n"], ["2", "second try\n"]] as const) {
      write(join(repo, "a.txt"), text);
      git(repo, "commit", "-qam", `rejected attempt ${n}`);
      rejected.push(at("HEAD"));
    }
    // The accepted build starts on the rejected head (a revision), its own commit on top.
    git(repo, "update-ref", "refs/heads/main", rejected[1]!);
    const { head } = built(id, { "a.txt": "accepted\n", "b.txt": "new\n" });
    git(repo, "update-ref", "refs/heads/main", start);
    return { head, rejected };
  }

  test("rejected attempts' commits never reach main; the intent binds candidate, base, tree, policy and checks", async () => {
    const { head, rejected } = stacked("t");
    const before = at();
    const { landed } = await landNow("t");
    expect(landed).toMatchObject({ ok: true });
    expect(git(repo, "rev-list", "--count", `${before}..main`)).toBe("1");
    for (const one of rejected) expect(() => git(repo, "merge-base", "--is-ancestor", one, "main"), one).toThrow();
    expect(git(repo, "show", "main:a.txt")).toBe("accepted");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("t (Toolroll task t)");
    const intent = store.handle.prepare("SELECT detail FROM action_ledger WHERE action = ?").get(LAND_INTENT)!;
    expect(JSON.parse(String(intent["detail"]))).toMatchObject({ policy: "squash", candidate: head, old: before, commit: at(), tree: git(repo, "rev-parse", `${head}^{tree}`), checks: "passed" });
  });

  test("undo reverts that one commit: main's files are as before the landing", async () => {
    stacked("t");
    const before = at();
    const { landed } = await landNow("t");
    const squash = landed?.ok === true ? landed.commit : "";
    const undone = await landNow("t", { undo: true });
    expect(undone.landed).toMatchObject({ ok: true, kind: "undo" });
    expect(git(repo, "rev-parse", "main^")).toBe(squash);
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${before}^{tree}`));
  });

  /** What a landing that died after making its commit leaves: that commit, and an unsettled intent naming it. */
  const diedAfterCommit = (head: string): string => {
    const before = at();
    const squash = git(repo, "commit-tree", `${head}^{tree}`, "-p", before, "-m", "t (Toolroll task t)");
    const runId = store.runsFor(store.lookupRef("t")!.id)[0]!.id;
    recordActionWhole(store.handle, { at: NOW.toISOString(), actor: "operator:alex", repo, taskId: "t", runId, action: LAND_INTENT, outcome: "pending", source: "request" },
      { v: 1, kind: "land", key: "0".repeat(16), ref: "refs/heads/main", old: before, commit: squash, mode: "ref", policy: "squash", candidate: head, tree: git(repo, "rev-parse", `${head}^{tree}`), checks: "passed" });
    return squash;
  };

  test("a crash between making the commit and moving main: the next landing settles it as abandoned and lands once", async () => {
    const { head } = stacked("t");
    const before = at();
    diedAfterCommit(head);
    expect((await landNow("t")).landed).toMatchObject({ ok: true });
    expect(git(repo, "rev-list", "--count", `${before}..main`)).toBe("1");
    const outcomes = store.handle.prepare("SELECT outcome FROM action_ledger WHERE action = ? ORDER BY id").all(LAND_SETTLED).map(row => String(row["outcome"]).replace(/^\d+:/, ""));
    expect(outcomes).toEqual(["abandoned", "landed"]);
  });

  test("a crash right after main moved: recovery records it landed, and the same task offers nothing more to land", async () => {
    const { head } = stacked("t");
    const squash = diedAfterCommit(head);
    git(repo, "update-ref", "refs/heads/main", squash, at());
    await land(store, "t", { key: "f".repeat(16), into: "main" }, person, access(), NOW, options());
    expect(landingOf(store, "t")?.intent).toMatchObject({ commit: squash, candidate: head });
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: true, landed: { commit: squash } });
    expect(at()).toBe(squash);
  });

  test("a stale yes: main moved after the look (even forward), so the yes refuses and nothing lands", async () => {
    stacked("t");
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    const other = git(repo, "commit-tree", `${at()}^{tree}`, "-p", at(), "-m", "someone else");
    git(repo, "update-ref", "refs/heads/main", other);
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false });
    expect(at()).toBe(other);
  });

  test("the first yes replayed after an undo writes nothing", async () => {
    stacked("t");
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: true, replayed: false });
    await landNow("t", { undo: true });
    const undone = at();
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: true, replayed: true });
    expect(at()).toBe(undone);
  });
});
