import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import { git, write } from "./harness.js";
import { broughtInOnBranch, handoffsOf, handoffWords, keptHandoffOf, land, landingOf, LAND_INTENT, readLanding, recognisedOnBranch } from "../../src/local-landing.js";
import { readGit } from "../../src/task-base.js";
import { run as execRun } from "../../src/exec.js";
import type { Runner } from "../../src/backend.js";
import { NOW, scratch, store, repo, person, markers, access, options, at, built, landNow, plain, moveProjectTo } from "./local-landing-fixture.js";

describe("checked-out main (everyday-9 A1): never touched; a kept commit and the exact command instead", () => {
  const planOf = async () => {
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error(JSON.stringify(read));
    return read.plan;
  };
  /** Every file and the index of the project folder, to show none changed. */
  const folderState = () => ({ status: git(repo, "status", "--porcelain=v1", "--untracked-files=all"), head: at("HEAD"), index: git(repo, "ls-files", "-s"),
    a: plain(join(repo, "a.txt")) });

  const folders: Record<string, () => void> = {
    "a clean folder on main": () => undefined,
    "a changed tracked file": () => writeFileSync(join(repo, "a.txt"), "my edit\n"),
    "a staged change": () => { writeFileSync(join(repo, "c.txt"), "staged\n"); git(repo, "add", "c.txt"); },
    "an untracked file": () => writeFileSync(join(repo, "notes.txt"), "mine\n"),
    "a merge in progress": () => writeFileSync(join(repo, ".git", "MERGE_HEAD"), `${at()}\n`),
  };
  for (const [name, make] of Object.entries(folders)) {
    test(`${name}: main and the folder stay exactly as they were; the commit is kept and the exact ff-only command is shown`, async () => {
      const { head } = built("t", { "a.txt": "two\n" });
      git(repo, "checkout", "-q", "main");
      make();
      const before = at(), was = folderState();
      const plan = await planOf();
      expect(plan.mode, name).toBe("handoff");
      const { landed } = await landNow("t");
      if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
      expect(at(), name).toBe(before);
      expect(folderState(), name).toEqual(was);
      expect(landed.commit).toBe(plan.squash?.commit);
      expect(git(repo, "rev-parse", landed.handoff.ref)).toBe(landed.commit);
      expect(landed.handoff.command).toBe(`git -C '${repo}' merge --ff-only ${landed.commit}`);
      expect(git(repo, "rev-parse", `${landed.commit}^{tree}`)).toBe(git(repo, "rev-parse", `${head}^{tree}`));
      expect(git(repo, "rev-parse", `${landed.commit}^`)).toBe(before);
      // The same yes again names the same commit, writing nothing new.
      expect(await land(store, "t", { key: plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: true, replayed: true, commit: landed.commit });
    });
  }

  test("the kept commit and its exact command are read back from the record (the task page after Land's redirect); another result has none", async () => {
    const { head } = built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    expect(keptHandoffOf(store, repo, "t", head)).toBeNull();
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
    expect(keptHandoffOf(store, repo, "t", head)).toEqual({ commit: landed.commit, branch: "main", command: landed.handoff.command,
      words: handoffWords(landed.handoff, landed.commit) });
    expect(keptHandoffOf(store, repo, "t", "0".repeat(40))).toBeNull();
    expect(keptHandoffOf(store, repo, "t", null)).toBeNull();
  });

  test("main checked out in another folder (an agent's checkout, say): refused with no command to run there; nothing touched", async () => {
    built("t", { "a.txt": "two\n" });
    const other = join(scratch(), "other");
    git(repo, "worktree", "add", "-q", other, "main");
    const before = at();
    const read = await readLanding(store, "t", access(), NOW, options());
    expect(read).toMatchObject({ ok: false, reason: "occupied" });
    expect(!read.ok && read.message).not.toContain("git ");
    expect(!read.ok && read.message).not.toContain(other);
    expect(at()).toBe(before);
    expect(plain(join(other, "a.txt"))).toBe("one\n");
  });

  /** The command as the shell reads it: printf stands in for git and prints each argument as it arrives. */
  const asTheShellReadsIt = (command: string): string[] =>
    execFileSync("/bin/sh", ["-c", command.replace(/^git /, "printf '%s\\0' ")], { cwd: markers, encoding: "utf8" }).split("\0").slice(0, -1);

  test("a project folder named with a space, $(…), a quote and a backslash: the copied command's folder is exactly the recorded one", async () => {
    moveProjectTo("my proj $(touch PWNED) it's \\ x");
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff?.command == null) throw new Error(JSON.stringify(landed));
    expect(asTheShellReadsIt(landed.handoff.command)).toEqual(["-C", repo, "merge", "--ff-only", landed.commit]);
    expect(existsSync(join(markers, "PWNED"))).toBe(false);
  });

  test("a project folder whose name holds a newline: no command at all, only what to run in the project folder", async () => {
    moveProjectTo("proj\nx");
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
    expect(landed.handoff.command).toBeNull();
    expect(handoffWords(landed.handoff, landed.commit)).toBe(`Toolroll can't write a safe command for this folder's name; run git merge --ff-only ${landed.commit} in your project folder.`);
  });

  test("HEAD elsewhere (detached at main's commit): only the branch moves; the folder stays where it was", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "--detach", "main");
    const was = at("HEAD");
    expect((await planOf()).mode).toBe("ref");
    expect((await landNow("t")).landed).toMatchObject({ ok: true, mode: "ref" });
    expect(at("HEAD")).toBe(was);
    expect(plain(join(repo, "a.txt"))).toBe("one\n");
  });

  test("main checked out between the look and the yes: refused, nothing moved, the folder untouched", async () => {
    built("t", { "a.txt": "two\n" });
    const plan = await planOf();
    expect(plan.mode).toBe("ref");
    const before = at();
    git(repo, "checkout", "-q", "main");
    expect(await land(store, "t", { key: plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false });
    expect(at()).toBe(before);
    expect(plain(join(repo, "a.txt"))).toBe("one\n");
  });

  test("the handoff's ref can't be created: nothing is reported kept; the same yes again keeps it and settles", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const plan = await planOf();
    let refused = false;
    const failing: Runner = (file, args, opts) => {
      if (!refused && args.includes("update-ref") && args.some(arg => arg.startsWith("refs/toolroll/land/"))) { refused = true; return Promise.resolve({ code: 1, stdout: "", stderr: "refused", timedOut: false } as never); }
      return execRun(file, args, opts);
    };
    expect(await land(store, "t", { key: plan.key, into: "main" }, person, access(), NOW, options({ git: failing }))).toMatchObject({ ok: false, reason: "git" });
    expect(handoffsOf(store, repo, "t")).toEqual([]);
    const again = await land(store, "t", { key: plan.key, into: "main" }, person, access(), NOW, options());
    expect(again).toMatchObject({ ok: true, mode: "handoff", commit: plan.squash?.commit });
    expect(handoffsOf(store, repo, "t").map(one => one.commit)).toEqual([plan.squash?.commit]);
  });

  test("a recorded handoff whose kept ref went missing: the same yes re-proves it, keeps it again, never reports it kept untrue", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const plan = await planOf();
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
    git(repo, "update-ref", "-d", landed.handoff.ref);
    expect(await land(store, "t", { key: plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: true, replayed: true, commit: landed.commit });
    expect(git(repo, "rev-parse", landed.handoff.ref)).toBe(landed.commit);
  });

  test("handed off, brought in by the person, then Undo: recorded as landed (granting nothing) and that exact commit reverted", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const before = at();
    const { landed } = await landNow("t");
    if (landed?.ok !== true || landed.handoff === null) throw new Error(JSON.stringify(landed));
    git(repo, "merge", "-q", "--ff-only", landed.commit);
    expect(recognisedOnBranch(store, repo, "t", git(repo, "rev-parse", "toolroll/t"), readGit)).toEqual({ words: `Landed on main (${landed.commit.slice(0, 7)})`, reverted: false });
    expect(broughtInOnBranch(store, repo, "t", readGit)).toBe(true);
    // With main still checked out, Undo says the exact revert to run there.
    const there = await readLanding(store, "t", access(), NOW, { ...options(), undo: true });
    expect(!there.ok && there.message).toContain(`revert --no-edit ${before}..${landed.commit}`);
    git(repo, "checkout", "-q", "work");
    const undone = await landNow("t", { undo: true });
    expect(undone.landed).toMatchObject({ ok: true, kind: "undo" });
    expect(git(repo, "rev-parse", "main^")).toBe(landed.commit);
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${before}^{tree}`));
    expect(landingOf(store, "t")).toMatchObject({ undone: true, intent: { commit: landed.commit, fromHandoff: expect.any(Number) } });
  });

  const intentCount = () => Number(store.handle.prepare("SELECT count(*) AS n FROM action_ledger WHERE action = ?").get(LAND_INTENT)!["n"]);

  for (const [name, folder, safe] of [["a space, $(…), a quote and a backslash", "my proj $(touch PWNED) it's \\ x", true], ["a newline", "proj\nx", false]] as const) {
    test(`an undo that conflicts, in a project folder named with ${name}: ${safe ? "the revert command's folder is exactly the recorded one" : "no command, only what to run"}`, async () => {
      moveProjectTo(folder);
      built("t", { "a.txt": "two\n" });
      expect((await landNow("t")).landed).toMatchObject({ ok: true });
      const later = join(scratch(), "later");
      git(repo, "worktree", "add", "-q", later, "main");
      write(join(later, "a.txt"), "three\n");
      git(later, "commit", "-qam", "later");
      git(repo, "worktree", "remove", later);
      const { landed } = await landNow("t", { undo: true });
      if (landed?.ok !== false) throw new Error(JSON.stringify(landed));
      expect(landed.reason).toBe("moved");
      const landedAt = landingOf(store, "t")!.intent;
      if (safe) {
        const command = landed.message.split("To undo it yourself: ")[1]!;
        expect(asTheShellReadsIt(command)).toEqual(["-C", repo, "revert", `${landedAt.old}..${landedAt.commit}`]);
        expect(existsSync(join(markers, "PWNED"))).toBe(false);
      } else {
        expect(landed.message).toContain(`Toolroll can't write a safe command for this folder's name; run git revert ${landedAt.old}..${landedAt.commit} in your project folder.`);
      }
    });
  }

  test("two handoffs keep both commits, each at its own ref; replaying the older never displaces the newer", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const first = await planOf();
    const one = await land(store, "t", { key: first.key, into: "main" }, person, access(), NOW, options());
    store.handle.prepare("UPDATE task SET title = ? WHERE id = 't'").run("Other words");
    const second = await planOf();
    const two = await land(store, "t", { key: second.key, into: "main" }, person, access(), NOW, options());
    if (one.ok !== true || two.ok !== true || one.handoff === null || two.handoff === null) throw new Error(JSON.stringify([one, two]));
    expect(one.commit).not.toBe(two.commit);
    expect(one.handoff.ref).toBe(`refs/toolroll/land/t/${one.commit}`);
    expect(git(repo, "rev-parse", one.handoff.ref)).toBe(one.commit);
    expect(git(repo, "rev-parse", two.handoff.ref)).toBe(two.commit);
    expect(await land(store, "t", { key: first.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: true, replayed: true, commit: one.commit });
    expect(git(repo, "rev-parse", two.handoff.ref)).toBe(two.commit);
    expect(git(repo, "rev-parse", one.handoff.ref)).toBe(one.commit);
  });

  test("two handoffs of the same commit (destination recorded between), merged: Undo's preview and yes agree and revert exactly it, recorded once", async () => {
    built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    const before = at();
    const first = await planOf();
    const one = await land(store, "t", { key: first.key, into: "main" }, person, access(), NOW, options());
    const second = await planOf();
    expect(second.key).not.toBe(first.key);
    const two = await land(store, "t", { key: second.key, into: "main" }, person, access(), NOW, options());
    if (one.ok !== true || two.ok !== true) throw new Error(JSON.stringify([one, two]));
    expect(two.commit).toBe(one.commit);
    git(repo, "merge", "-q", "--ff-only", one.commit);
    git(repo, "checkout", "-q", "work");
    // A key that isn't the preview's records nothing.
    const intentsBefore = intentCount();
    expect(await land(store, "t", { key: "f".repeat(16), undo: true }, person, access(), NOW, options())).toMatchObject({ ok: false, reason: "stale" });
    expect(intentCount()).toBe(intentsBefore);
    const undone = await landNow("t", { undo: true });
    expect(undone.landed).toMatchObject({ ok: true, kind: "undo" });
    expect(git(repo, "rev-parse", "main^")).toBe(one.commit);
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${before}^{tree}`));
    const reconciled = store.handle.prepare("SELECT detail FROM action_ledger WHERE action = ?").all(LAND_INTENT)
      .map(row => JSON.parse(String(row["detail"])) as { kind: string; commit: string }).filter(d => d.kind === "land" && d.commit === one.commit);
    expect(reconciled).toHaveLength(1);
  });
});
