/**
 * Attack: make Land on main (everyday-8 #1, src/local-landing.ts) change something a person didn't say yes to, or run
 * something of the repository's. The ways in: a destination some checkout has checked out (the person's own folder
 * included), or a symbolic one naming another branch; a branch that moved, before the look or between the look and the
 * write; a branch switched mid-landing; check bindings changed during the git reads; a stale or replayed yes; a
 * project-restricted person triggering another project's recovery; a checkout whose git config, hooks or attributes
 * name a program; a `.git` that is a link; hostile branch names; a crash between git and the record; an undo over
 * later work; a project that publishes through pull requests. Guard: only an unoccupied, non-symbolic branch moves,
 * never a checkout's files; hardened git bound to the project's record; `update-ref --no-deref` with the expected old
 * commit after a last in-transaction check of authority, policy, receipt and check bindings; a key pinning everything
 * the person saw; recovery that only records, for people who may land there.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { git, write } from "./harness.js";
import { addApprover } from "../../src/scope.js";
import { assignmentOf } from "../../src/assignment.js";
import { verifyApproverByPassword } from "../../src/principal.js";
import { gitCommand, land, landableBranch, landingOf, landingWords, LAND_INTENT, readLanding, shownName, unsafeInCommand } from "../../src/local-landing.js";
import { recordActionWhole } from "../../src/action-ledger.js";
import { EXIT, runOperate } from "../../src/operate.js";
import { requestFollowUpChecks, runFollowUpCheck } from "../../src/result-follow-ups.js";
import { NOW, scratch, store, repo, root, person, markers, access, options, at, built, password, landNow, plain, settles, racing, reopenStore } from "./local-landing-fixture.js";

describe("land on main: the legitimate path", () => {
  test("an unoccupied main moves; no folder's files are touched; the destination is recorded; the same yes again writes nothing", async () => {
    const { head } = built("t1", { "a.txt": "two\n", "b.txt": "new\n" });
    writeFileSync(join(repo, "notes.txt"), "my own work\n");
    const before = at();
    const read = await readLanding(store, "t1", access(), NOW, options());
    expect(read.ok && "plan" in read && read.plan).toMatchObject({ mode: "ref", checks: "passed", ref: "refs/heads/main", recorded: false, candidate: head,
      squash: { policy: "squash", message: "t1 (Toolroll task t1)", fileCount: 2, added: 2, removed: 1 } });
    const { landed } = await landNow("t1");
    expect(landed).toMatchObject({ ok: true, replayed: false, mode: "ref" });
    // One new commit: the candidate's exact tree on main's commit.
    expect(at()).toBe(landed?.ok && landed.commit);
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${head}^{tree}`));
    expect(git(repo, "rev-list", "--parents", "-n", "1", "main")).toBe(`${at()} ${before}`);
    // The person's folder (on its own branch, with its own change) is exactly as it was.
    expect(plain(join(repo, "a.txt"))).toBe("one\n");
    expect(plain(join(repo, "notes.txt"))).toBe("my own work\n");
    expect(landingOf(store, "t1")?.intent).toMatchObject({ commit: at(), candidate: head });
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    expect(await land(store, "t1", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: true, replayed: true });
    expect(await readLanding(store, "t1", access(), NOW, options())).toMatchObject({ ok: true, landed: { commit: at() } });
  });

  test("a project with no check command lands, saying no check ran; one whose checks changed since doesn't", async () => {
    store.clearVerifyCommand(repo, "alex", NOW);
    built("t3", { "a.txt": "two\n" }, { checked: false });
    const read = await readLanding(store, "t3", access(), NOW, options());
    expect(read.ok && "plan" in read && read.plan.checks).toBe("none");
    store.setVerifyCommand({ repo, command: "true", timeoutMs: 60_000, approvedBy: "alex" }, new Date(NOW.getTime() + 1000));
    const later = new Date(NOW.getTime() + 2000);
    expect(assignmentOf(store, "t3", later, { principal: "operator", repos: [repo] }, root)?.state).toBe("complete");
    expect(await readLanding(store, "t3", access(), later, options())).toMatchObject({ ok: false, reason: "checks" });
  });

  test("checks run again after Accept (everyday-9 A2): it stays Complete; a pass lands, a failure blocks Land with the reason", async () => {
    const heads = { "t-pass": built("t-pass", { "a.txt": "t-pass\n" }).head, "t-fail": built("t-fail", { "a.txt": "t-fail\n" }).head };
    let tick = 0;
    for (const [id, command, passes] of [["t-pass", "true && true", true], ["t-fail", "false", false]] as const) {
      const later = new Date(NOW.getTime() + ++tick * 1000), after = new Date(NOW.getTime() + ++tick * 1000);
      store.setVerifyCommand({ repo, command, timeoutMs: 60_000, approvedBy: "alex" }, later);
      const runId = store.runsFor(store.lookupRef(id)!.id)[0]!.id;
      const asked = requestFollowUpChecks(store, { runId, level: "full", actor: "operator:alex", why: "person" }, after);
      if (!asked.ok) throw new Error(JSON.stringify(asked));
      expect(await runFollowUpCheck(store, root, asked.request, { now: () => after }), command).toMatchObject({ state: passes ? "passed" : "failed", head: heads[id] });
      expect(assignmentOf(store, id, after, { principal: "operator", repos: [repo] }, root)?.state, command).toBe("complete");
      const read = await readLanding(store, id, access(), after, options());
      if (passes) {
        expect(read.ok && "plan" in read && read.plan.checks, command).toBe("passed");
        if (!read.ok || !("plan" in read)) throw new Error("plan");
        expect(await land(store, id, { key: read.plan.key, into: "main" }, person, access(), after, options()), command).toMatchObject({ ok: true });
        expect(git(repo, "show", "main:a.txt")).toBe(id);
      } else {
        expect(read, command).toMatchObject({ ok: false, reason: "checks" });
        expect(!read.ok && read.message, command).toContain("stays Complete");
      }
    }
  });

  test("not accepted yet: nothing lands", async () => {
    built("t5", { "a.txt": "two\n" }, { complete: false });
    expect(await readLanding(store, "t5", access(), NOW, options())).toMatchObject({ ok: false, reason: "not-complete" });
  });
});

describe("attack: a destination that isn't a free, real branch", () => {
  const refusals: Record<string, { setup: () => void; reason: string; says?: (head: string) => string }> = {
    "main is a symbolic ref to another branch": { setup: () => { git(repo, "branch", "other", "main"); git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/other"); }, reason: "destination" },
    "main moved on since the work started": { setup: () => { git(repo, "checkout", "-q", "main"); write(join(repo, "c.txt"), "later\n"); git(repo, "add", "-A"); git(repo, "commit", "-qm", "later"); git(repo, "checkout", "-q", "work"); }, reason: "moved", says: () => "Send it back: Toolroll builds it again on the current main" },
    "a .git that is a link": { setup: () => { renameSync(join(repo, ".git"), join(scratch(), "real-git")); symlinkSync(join(scratch(), "real-git"), join(repo, ".git")); }, reason: "destination" },
  };
  for (const [name, row] of Object.entries(refusals)) {
    test(`${name}: refused, nothing changed`, async () => {
      const { head } = built("t", { "a.txt": "two\n" });
      row.setup();
      const before = git(repo, "rev-parse", "refs/heads/main");
      const read = await readLanding(store, "t", access(), NOW, options());
      expect(read, name).toMatchObject({ ok: false, reason: row.reason });
      if (row.says !== undefined) expect(!read.ok && read.message, name).toContain(row.says(head));
      expect(git(repo, "rev-parse", "refs/heads/main"), name).toBe(before);
    });
  }

  test("a symbolic destination is refused before the lock too, with a key read earlier; the branch it names never moves", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    git(repo, "branch", "other", "main");
    const other = at("other");
    git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/other");
    expect(await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false, reason: "destination" });
    expect(at("other")).toBe(other);
  });

  test("hostile branch names never become a destination", () => {
    for (const name of ["-x", "a..b", "toolroll/t1", ".hidden", "a/.b", "x.lock", "HEAD", "a b", "a\nb", "a~1", "a^", "a:b", "", "x".repeat(101)]) expect(landableBranch(name), JSON.stringify(name)).toBe(false);
    for (const name of ["main", "release/1.2", "feature_x"]) expect(landableBranch(name), name).toBe(true);
  });
});

describe("attack: the repository's own config, hooks and attributes", () => {
  const program = (name: string) => {
    const path = join(scratch(), `${name}.sh`);
    writeFileSync(path, `#!/bin/sh\necho ran > '${join(markers, name)}'\ncat\n`);
    chmodSync(path, 0o755);
    return path;
  };
  test("hooks never run: a reference-transaction hook stays silent while main moves", async () => {
    const { head } = built("t", { "a.txt": "two\n" });
    for (const hook of ["reference-transaction", "post-checkout", "post-merge", "post-commit", "pre-commit", "commit-msg"]) {
      writeFileSync(join(repo, ".git", "hooks", hook), `#!/bin/sh\necho ran > '${join(markers, hook)}'\n`);
      chmodSync(join(repo, ".git", "hooks", hook), 0o755);
    }
    expect((await landNow("t")).landed).toMatchObject({ ok: true });
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${head}^{tree}`));
    for (const hook of ["reference-transaction", "post-checkout", "post-merge", "post-commit", "pre-commit", "commit-msg"]) expect(existsSync(join(markers, hook)), hook).toBe(false);
  });

  const configs: Record<string, (path: string) => void> = {
    "a smudge filter": path => { git(repo, "config", "filter.evil.smudge", path); writeFileSync(join(repo, ".git", "info", "attributes"), "* filter=evil\n"); },
    "an fsmonitor": path => git(repo, "config", "core.fsmonitor", path),
    "an include": path => { writeFileSync(join(scratch(), "inc"), `[core]\n\tfsmonitor = ${path}\n`); git(repo, "config", "include.path", join(scratch(), "inc")); },
    "a hooks path": path => { mkdirSync(join(scratch(), "hooks")); writeFileSync(join(scratch(), "hooks", "reference-transaction"), `#!/bin/sh\n${path}\n`); chmodSync(join(scratch(), "hooks", "reference-transaction"), 0o755); git(repo, "config", "core.hooksPath", join(scratch(), "hooks")); },
  };
  for (const [name, plant] of Object.entries(configs)) {
    test(`${name} in the project's config never runs`, async () => {
      built("t", { "a.txt": "two\n" });
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      plant(program("planted"));
      await landNow("t");
      expect(existsSync(join(markers, "planted")), name).toBe(false);
    });
  }

  test("a file name with a terminal escape, a newline and a bidi override can't spoof the yes; the key binds the raw name", async () => {
    const hostile = "a\u001b[2J\nb\u202ec.txt";
    built("t", { [hostile]: "x\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    expect(read.plan.squash?.files).toEqual([hostile]);
    const shown = landingWords(read.plan).join("\n");
    expect(shown).not.toMatch(/[\u001b\u202e]/);
    expect(shown.split("\n")[0]).toContain("a\\u{1b}[2J\\u{a}b\\u{202e}c.txt");
    // A task title with ESC, U+202E, U+200B and U+FEFF: neither the yes nor the commit message (git log) carries them.
    store.handle.prepare("UPDATE task SET title = ? WHERE id = 't'").run("fix\u001b[31m it\u202e\u200b\ufeffnow");
    const again = await readLanding(store, "t", access(), NOW, options());
    if (!again.ok || !("plan" in again)) throw new Error("plan");
    expect(again.plan.squash?.message).toBe("fix [31m it now (Toolroll task t)");
    expect(landingWords(again.plan).join("\n")).not.toMatch(/[\u001b\u202e\u200b\ufeff]/);
    expect((await land(store, "t", { key: again.plan.key, into: "main" }, person, access(), NOW, options())).ok).toBe(true);
    expect(git(repo, "log", "-1", "--format=%B", "main")).toBe("fix [31m it now (Toolroll task t)");
    // Two names that would show alike never share a key: the key is over the raw names.
    expect(shownName("a\\u{1b}")).not.toBe(shownName("a\u001b"));
  });

  test("a tree that needs a Git filter (LFS) or holds a submodule is refused", async () => {
    built("t", { ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n", "x.bin": "pointer\n" });
    expect(await readLanding(store, "t", access(), NOW, options())).toMatchObject({ ok: false, reason: "unsupported" });
  });
});

describe("attack: races, replays, access and crashes", () => {
  test("the branch moves right before the write: the swap refuses, the other commit stays", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    let other = "";
    const result = await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options({ git: racing("update-ref", () => {
      other = git(repo, "commit-tree", `${at()}^{tree}`, "-p", at(), "-m", "someone else");
      git(repo, "update-ref", "refs/heads/main", other);
    }) }));
    expect(result).toMatchObject({ ok: false, reason: "moved" });
    expect(at()).toBe(other);
  });

  test("main made a symbolic ref right before the write: the write never follows it; the branch it names stays put", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    let other = "";
    await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options({ git: racing("update-ref", () => {
      git(repo, "branch", "other", "main");
      other = at("other");
      git(repo, "symbolic-ref", "refs/heads/main", "refs/heads/other");
    }) }));
    expect(at("other")).toBe(other);
  });

  test("a branch switch right before the write: no checkout's index or files are touched", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    git(repo, "checkout", "-q", "-b", "side", "main");
    await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options({ git: racing("update-ref", () => git(repo, "checkout", "-q", "main")) }));
    // The folder's files stay as they were (git would show its branch moved; nothing rewrote the files under it).
    expect(plain(join(repo, "a.txt"))).toBe("one\n");
  });

  test("the check command changes during the git reads: the last check refuses; main unchanged", async () => {
    built("t", { "a.txt": "two\n" });
    const before = at();
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    // The second checkout listing inside the yes is the final check's, after the intent: the binding changes there.
    const result = await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options({ git: racing("list", () =>
      store.setVerifyCommand({ repo, command: "npm test", timeoutMs: 60_000, approvedBy: "alex" }, NOW), 2) }));
    expect(result).toMatchObject({ ok: false, reason: "stale" });
    expect(at()).toBe(before);
  });

  test("a stale yes refuses; nothing changed", async () => {
    built("t", { "a.txt": "two\n" });
    const read = await readLanding(store, "t", access(), NOW, options());
    if (!read.ok || !("plan" in read)) throw new Error("plan");
    store.setVerifyCommand({ repo: `quick:${repo}`, command: "npm run quick", timeoutMs: 60_000, approvedBy: "alex" }, NOW);
    const stale = await land(store, "t", { key: read.plan.key, into: "main" }, person, access(), NOW, options());
    expect(stale, JSON.stringify(stale)).toMatchObject({ ok: false, reason: "stale" });
    expect(await land(store, "t", { key: "f".repeat(16), into: "main" }, person, access(), NOW, options())).toMatchObject({ ok: false, reason: "stale" });
  });

  test("the local owner's act isn't in flight: refused at the moment of use", async () => {
    built("t", { "a.txt": "two\n" });
    const before = at();
    expect((await landNow("t", { authority: { kind: "local" } })).landed).toMatchObject({ ok: false, reason: "authority" });
    expect(at()).toBe(before);
  });

  const pending = (base: string, head: string, mode: "ref" | "files" = "ref") => {
    const runId = store.runsFor(store.lookupRef("t")!.id)[0]!.id;
    recordActionWhole(store.handle, { at: NOW.toISOString(), actor: "operator:alex", repo, taskId: "t", runId, action: LAND_INTENT, outcome: "pending", source: "request" },
      { v: 1, kind: "land", key: "0".repeat(16), ref: "refs/heads/main", old: base, commit: head, mode });
  };

  test("a person without this project never triggers its pending recovery", async () => {
    const { head, base } = built("t", { "a.txt": "two\n" });
    pending(base, head);
    const sam = addApprover(store, "sam", NOW, { name: "alex", token: password });
    if (!sam.ok) throw new Error("sam");
    const elsewhere = join(scratch(), "elsewhere");
    expect(store.setAccountProjects("sam", [elsewhere], "alex", NOW)).toEqual({ ok: true });
    const proved = verifyApproverByPassword(store, "sam", sam.token, [elsewhere]);
    if (!proved.ok) throw new Error("sam password");
    expect(await land(store, "t", { key: "0".repeat(16), into: "main" }, { kind: "person", who: proved.who }, { repos: [elsewhere] }, NOW, options())).toMatchObject({ ok: false });
    expect(await land(store, "t", { key: "0".repeat(16), into: "main" }, { kind: "person", who: proved.who }, { repos: null }, NOW, options())).toMatchObject({ ok: false, reason: "authority" });
    expect(settles()).toBe(0);
  });

  test("a crash after the write: the next landing records it; files are never touched by recovery", async () => {
    const { head, base } = built("t", { "a.txt": "two\n" });
    git(repo, "update-ref", "refs/heads/main", head, base);
    pending(base, head);
    await land(store, "t", { key: "f".repeat(16), into: "main" }, person, access(), NOW, options());
    expect(landingOf(store, "t")?.intent.commit).toBe(head);
    expect(plain(join(repo, "a.txt"))).toBe("one\n");
  });

  test("an earlier version's files-mode intent, or a branch now symbolic: left to the person, nothing read-tree'd", async () => {
    const { head, base } = built("t", { "a.txt": "two\n" });
    git(repo, "checkout", "-q", "main");
    git(repo, "update-ref", "refs/heads/main", head, base);
    pending(base, head, "files");
    await land(store, "t", { key: "f".repeat(16), into: "main" }, person, access(), NOW, options());
    expect(landingOf(store, "t")).toBeNull();
    // The folder's files stay at the old commit: recovery never moves them.
    expect(plain(join(repo, "a.txt"))).toBe("one\n");
  });

  test("a crash before the write: settled as abandoned, and the next landing goes ahead", async () => {
    const { head, base } = built("t", { "a.txt": "two\n" });
    pending(base, head);
    expect((await landNow("t")).landed).toMatchObject({ ok: true });
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${head}^{tree}`));
  });
});

describe("the command", () => {
  test("bare shows what lands and its key; --yes --key lands it with a password; a missing key refuses", async () => {
    const { head } = built("t", { "a.txt": "two\n" });
    const lines: string[] = [];
    const cli = (argv: string[]) => { lines.length = 0; return runOperate("task", argv, line => lines.push(line), { databaseFile: join(scratch(), "orders.db"), now: NOW }); };
    store.close();
    expect(await cli(["land", "t", "--into", "main"]), lines.join("\n")).toBe(EXIT.ok);
    const key = /--key ([0-9a-f]{16})/.exec(lines.join("\n"))?.[1];
    expect(lines.join("\n")).toContain("Lands 1 commit on main: a.txt (+1 −1).");
    // Said up front: from a plain shell, the yes asks for a name and password.
    expect(lines.join("\n")).toContain("--as <you>");
    expect(lines.join("\n")).toContain("That asks for your Toolroll password.");
    expect(await cli(["land", "t", "--into", "main", "--yes", "--as", "alex", "--token", password])).toBe(EXIT.usage);
    expect(await cli(["land", "t", "--into", "main", "--yes", "--key", key!, "--as", "alex", "--token", password]), lines.join("\n")).toBe(EXIT.ok);
    expect(git(repo, "rev-parse", "main^{tree}")).toBe(git(repo, "rev-parse", `${head}^{tree}`));
    reopenStore();
  });

  test("no password set yet (a solo install): a shell is never this computer's owner; it says where landing works and never prompts (everyday-9 C3)", async () => {
    const { base } = built("t", { "a.txt": "two\n" });
    const stamp = NOW.toISOString();
    store.handle.prepare("INSERT INTO local_mode (id, owner, generation, enabled, initialized_at, changed_at) VALUES (1, 'alex', 1, 1, ?, ?)").run(stamp, stamp);
    store.handle.prepare("UPDATE approver SET password_set = 0").run();
    const lines: string[] = [];
    const cli = (argv: string[]) => { lines.length = 0; return runOperate("task", argv, line => lines.push(line), { databaseFile: join(scratch(), "orders.db"), now: NOW }); };
    store.close();
    const words = "Land it from the workbench (B) or the task page in the browser; from a shell it needs a Toolroll password (`toolroll password set`).";
    expect(await cli(["land", "t", "--into", "main", "--json"]), lines.join("\n")).toBe(EXIT.ok);
    const key = (JSON.parse(lines.join("\n")) as { plan: { key: string } }).plan.key;
    expect(await cli(["land", "t", "--into", "main"]), lines.join("\n")).toBe(EXIT.ok);
    expect(lines.join("\n")).toContain(words);
    expect(lines.join("\n")).not.toContain("--as <you>");
    // Knowing the key and saying yes from a shell proves no person: refused before any prompt, and nothing lands.
    expect(await cli(["land", "t", "--into", "main", "--yes", "--key", key, "--as", "alex", "--token", password]), lines.join("\n")).toBe(EXIT.refused);
    expect(lines.join("\n")).toContain(words);
    expect(git(repo, "rev-parse", "main")).toBe(base);
    reopenStore();
  });
});

describe("one set of characters no copyable command holds (everyday-9 C2)", () => {
  test("the console and the workbench refuse exactly the same characters, so a written command always shows whole", () => {
    // The workbench's own list, read from its source (tui/crates/toolroll-api/src/client.rs hidden_or_control).
    const rust = readFileSync("tui/crates/toolroll-api/src/client.rs", "utf8");
    const body = /fn hidden_or_control\(c: char\) -> bool \{([\s\S]*?)\n\}/.exec(rust)?.[1] ?? "";
    const ranges = [...body.matchAll(/'\\u\{([0-9a-f]+)\}'(?:\.\.='\\u\{([0-9a-f]+)\}')?/g)]
      .map(m => [parseInt(m[1]!, 16), parseInt(m[2] ?? m[1]!, 16)] as const);
    expect(ranges.length).toBeGreaterThan(5);
    const refusedByWorkbench = (code: number) => ranges.some(([from, to]) => code >= from && code <= to);
    for (let code = 0; code <= 0x3000; code++) {
      expect(unsafeInCommand(String.fromCodePoint(code)), `U+${code.toString(16)}`).toBe(refusedByWorkbench(code));
    }
    expect(unsafeInCommand("\ufeff")).toBe(refusedByWorkbench(0xfeff));
    // Save as branch and Land write no command for such a folder (words say what to run instead): U+2060 among them.
    for (const hidden of ["\u2060", "\u2064", "\u200b", "\u202e", "\u001b"]) expect(gitCommand(`/home/me/a${hidden}b`, ["merge", "--ff-only", "x"])).toBeNull();
    expect(gitCommand("/home/me/café", ["merge"])).toBe("git -C '/home/me/café' merge");
  });
});
